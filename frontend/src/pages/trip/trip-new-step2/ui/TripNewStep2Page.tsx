import { type ReactElement, useEffect, useState } from 'react';
import { useRouter } from 'expo-router';
import { isAxiosError } from 'axios';

import { nightlyBaseCards, toBaseSections } from '../model/baseSections';
import { sigunguLabel } from '@/features/trip';
import {
  staySheetCandidates,
  staySheetRegionNotice,
  staySheetSections,
} from '../model/staySheetSections';
import { deriveEndDate } from '@/features/create-trip';
import { useTripWizardStore } from '@/features/create-trip';
import { useSavedStays } from '@/features/trip';
import { isOptimisticSavedStayId, savedStayKey } from '@/features/save-stay';
import { useStayAddresses } from '../model/useStayAddresses';
import { useAssignBase, useTripBases } from '@/features/assign-trip-base';
import {
  StaySelectSheet,
  type AssignFailure,
  type StaySelectCandidate,
} from './StaySelectSheet';
import type { TripDestination } from '@/shared/api/index.schemas';
import {
  guardPress,
  openPressGuardWindow,
  usePressLock,
} from '@/shared/lib/pressGuard';
import { goBackOr } from '@/shared/lib/goBackOr';
import { shellTabHref } from '@/shared/ui/BottomTabBar';
import { SAVED_LIST_LOAD_FAILED_TOAST } from '@/shared/ui/savedListLoadToast';
import { showToast } from '@/shared/ui/Toast';
import {
  CuratedStaysSection,
  CuratedStaysSheet,
  useCuratedStaysController,
  type CuratedStaysController,
} from '@/widgets/curated-stays';
import {
  TripWizardStep2Screen,
  type Step2Variant,
} from './TripWizardStep2Screen';

/**
 * g02 거점 숙소 2/4 배선(TRIP-672 재작성) — 두 조회 · 스토어 · 라우터를 잇는다. 화면은 이 중
 * 어느 것도 모르고 완성된 카드 뷰모델만 받는다.
 *
 *  1. **박별 카드 파생** — `toBaseSections`(정렬·박 라벨 소유) → `nightlyBaseCards`(밤 목록·지역·
 *     날짜·숙소명 조인)로 여행 기간의 밤 수만큼 카드를 만든다(TRIP-1010 — 박수 합 밖의 밤은 마지막 여행지). 배정된 밤은 숙소명, 미배정 밤은
 *     화면이 "숙소 미정"으로 그린다(옵션 A).
 *  2. **변형 판정(옵션 A — empty 없음)** — `createdTripId` 부재 → notrip · 조회 실패 → error ·
 *     진행 중 → loading · 그 밖 → default. **empty가 없다**: 목적지가 있으면(step1에서 강제)
 *     배정이 0이어도 기간의 밤 카드가 전부 "숙소 미정"으로 뜬다.
 *  3. **조회 껐다 켜기** — 위저드는 `Stack.Protected` 밖이라 딥링크로 tripId 없이 열린다.
 *     `enabled: tripId !== undefined`로 그때 요청을 아예 안 보낸다.
 *
 * 옛 후보 하트 배정 모델(coverage 차단 게이트·연박 묶음·fixSheet)은 통째로 걷혔다(D2). 두 CTA는
 * 게이트 없이 h04(방식 선택)로 간다 — 2/4를 `back()`으로 걷고 h04를 `push`한다(TRIP-1265). 그래야
 * 스택이 당일치기(step1 → h04 push)와 같은 모양이 되어 h04의 뒤로가기(‹·스와이프)가 박수와
 * 상관없이 1/4로 간다. `replace`는 루트 스택에서 위저드 중첩 스택째 바꿔 끼워 뒤로가 홈으로 갔다.
 *
 * S9(TRIP-673) 재연결 — S8이 no-op stub으로 둔 카드 탭을 숙소 선택 시트 오픈으로 잇는다:
 *  1. **카드 탭 → 시트 오픈** — `onPressCard(nightNumber)`가 `openNight`을 세우고, 그 밤 카드가
 *     있으면 `<StaySelectSheet>`를 화면의 형제로 조건부 마운트한다(자매 시트 관례).
 *  2. **드래프트·구간은 배선 소유** — 시트는 무상태다. 선택 savedStayId·시트 열림·실패 플래그를
 *     이 페이지가 `useState`로 지고, 지정 시 밤 ISO를 파생해 POST 인자를 만든다.
 *  3. **밤 구간 파생**(★1) — `NightlyBaseCard`엔 밤 ISO가 없어 `startDate + (nightNumber-1)일`로
 *     파생한다(`deriveEndDate` 재사용). `dateFrom`=밤 ISO, `dateTo`=밤+1일(체크아웃 배타).
 *  4. **지정 커밋** — `useAssignBase().mutate({tripId, data:{savedStayId,dateFrom,dateTo}}, {onSuccess,
 *     onError})`. 성공→시트 닫기(+선택 초기화), 실패→시트 유지 + 인라인 오류(INV-4). 무효화는
 *     `useAssignBase` 내부 부작용이라 배선이 직접 안 부른다(01b §7-1).
 */
export function TripNewStep2Page(): ReactElement {
  const router = useRouter();
  const tripId = useTripWizardStore((state) => state.createdTripId);
  const startDate = useTripWizardStore((state) => state.startDate);
  const endDate = useTripWizardStore((state) => state.endDate);
  const destinations = useTripWizardStore((state) => state.destinations);
  const party = useTripWizardStore((state) => state.party);

  // 거점 숙소를 고르는 이 순간에 첫 목적지 인기 숙소 줄을 보인다(숙소 노출, 아웃바운드 src=trip-new — #2137). 지역 규칙은
  // h15·일정 결과와 같다(seq 최소 — 코드가 있으면 코드, 없으면 이름을 city 로). 여행이 없으면(딥링크 notrip) 묻지 않는다.
  const destination =
    tripId === undefined
      ? undefined
      : [...destinations].sort((a, b) => a.seq - b.seq)[0];
  const curated = useCuratedStaysController({
    regionCode: destination?.regionCode ?? undefined,
    city: destination?.regionCode ? undefined : destination?.region,
    regionName: destination?.region,
    trip: { checkin: startDate, checkout: endDate, adults: party },
    src: 'trip-new',
    variant: 'lane',
    showBrowseAll: destination !== undefined,
    title: destination && `${destination.region} 인기 숙소`,
    testIDPrefix: 'trip-base-curated',
  });
  // TRIP-1754 — 인기 숙소 하트가 그려질 때만, 저장 목록 확정 실패가 켜지는 순간 토스트 1회(h15 선례).
  const curatedSavedListFailed =
    !curated.hidden && curated.savedListFailureConfirmed;
  useEffect(() => {
    if (curatedSavedListFailed) showToast(SAVED_LIST_LOAD_FAILED_TOAST);
  }, [curatedSavedListFailed]);

  /** 두 출구 CTA의 공통 목적지 — 2/4를 걷고(`back`) 방식 선택(h04)을 `push`. 순서가 계약이다:
   * 거꾸로면 back이 방금 얹은 h04를 치운다. `tripId`는 CTA가 보이는 얼굴에선 `notrip`이 먼저 이겨
   * 항상 정의되지만, 그 사실을 컴파일러에 알리는 가드를 둔다. */
  function goToMethod(): void {
    if (tripId === undefined) return;
    goBackOr(router, shellTabHref('home'));
    router.push({
      pathname: '/trips/[tripId]/itinerary/method',
      params: { tripId },
    });
  }

  return (
    <BaseNightsFlow
      tripId={tripId}
      startDate={startDate}
      endDate={endDate}
      destinations={destinations}
      // TRIP-1013 #038 수신 — 지정 직후의 창 안이면 무시. `BaseNightsFlow` 안(onGenerate)이 아니라
      // 여기서 건다: 여행 단위 화면(`TripBasesPage`)의 출구는 관찰 밖이라 가드 밖에 둔다.
      onExit={guardPress(goToMethod)}
      onBack={() => goBackOr(router, shellTabHref('home'))}
      onRestart={() => router.push('/trips/new/step1')}
      curated={curated}
    />
  );
}

/** 여행 단위 입구(`TripBasesPage`)만 넘긴다 — 여행 자체를 서버에서 조회하는 상태. 위저드는
 * 스토어에서 읽으므로 없다. */
interface TripLoad {
  isPending: boolean;
  isError: boolean;
  refetch: () => unknown;
}

export interface BaseNightsFlowProps {
  tripId: string | undefined;
  startDate: string | undefined;
  endDate: string | undefined;
  destinations: TripDestination[];
  /** 두 CTA(주·보조)의 출구. */
  onExit: () => void;
  onBack: () => void;
  /** notrip 얼굴 "처음부터". */
  onRestart: () => void;
  tripLoad?: TripLoad;
  /** TRIP-1082 — 거점 편집 얼굴의 [완료](있으면 편집 얼굴). 연타 가드로 감싸지 않는다 — 여행 단위
   *  출구는 가드 밖(TRIP-1013 AC-S). */
  onDone?: () => void;
  /** 인기 숙소 줄 — 위저드 2/4 만 넘긴다(여행 단위 거점 편집은 없음). 시트는 이 흐름의 화면 루트 형제로 둔다. */
  curated?: CuratedStaysController;
}

/**
 * TRIP-1011 C — 거점 화면 공통 배선. 위저드 2/4(`TripNewStep2Page`, 스토어 출처)와 여행 단위 화면
 * (`TripBasesPage`, 서버 여행 출처)이 **여행 값과 출구만 바꿔** 같은 조회·시트·지정을 쓴다. 본문이
 * 이 파일에 남는 이유는 구조 가드(AC-3·1010·1011 긍정 단언)가 이 파일을 보기 때문이다.
 */
export function BaseNightsFlow({
  tripId,
  startDate,
  endDate,
  destinations,
  onExit,
  onBack,
  onRestart,
  tripLoad,
  onDone,
  curated,
}: BaseNightsFlowProps): ReactElement {
  const router = useRouter();

  const savedStays = useSavedStays({ enabled: tripId !== undefined });
  const bases = useTripBases(tripId);
  const assignBase = useAssignBase();

  // 시트 드래프트는 배선이 소유한다(시트는 무상태) — 어느 밤이 열렸나·무엇을 골랐나·직전 지정이
  // 실패했나.
  const [openNight, setOpenNight] = useState<number | null>(null);
  const [selectedSavedStayId, setSelectedSavedStayId] = useState<string | null>(
    null
  );
  const [assignFailure, setAssignFailure] = useState<AssignFailure | null>(
    null
  );
  // in-flight 잠금(usePressLock — 상태와 달리 같은 틱에 즉시 읽힌다). 지정 요청이 날아가 응답을
  // 기다리는 동안 재탭이 잉여 POST 를 만들지 않게 한다. `isPending` 은 다음 렌더에야 반영돼
  // 같은 틱 이중탭을 못 막으므로, 그 창을 이 잠금이 닫는다(S8 재작성에서 드롭된 잠금 복원).
  const assignLock = usePressLock();

  const savedStayList = savedStays.data ?? [];
  const assignments = bases.data ?? [];
  // TRIP-1011 — 시트 섹션 재료(숙소 주소). TRIP-1028 — 시트를 처음 열 때 묻기 시작하고, 닫아도
  // 끄지 않는다(닫는 사이 새로 저장한 숙소도 바로 묻는다). 훅은 시트가 아니라 페이지에 둔다 —
  // 시트와 함께 언마운트되면 응답 전 닫기가 요청을 취소해 다시 열 때 또 묻는다.
  const [sheetEverOpened, setSheetEverOpened] = useState(false);
  const stayAddresses = useStayAddresses(savedStayList, {
    enabled: sheetEverOpened,
  });
  // 딥링크 진입에서는 빈 문자열이 그대로 흘러간다 — 목적지가 없어 카드는 어차피 0장이다.
  const tripStartDate = startDate ?? '';

  const sections = toBaseSections(assignments, savedStayList, {
    startDate: tripStartDate,
  });
  // 카드 수(여행 기간 · 남은 밤 채움)는 nightlyBaseCards 가 소유한다 — 배선은 종료일을 넘기기만 한다(TRIP-1010).
  // TRIP-1588 — 배정 밤 썸네일 그림 키는 그 밤 숙소의 savedStayKey(저장 목록·시트와 같은 그림).
  const stayById = new Map(
    savedStayList.map((stay) => [stay.savedStayId, stay] as const)
  );
  const cards = nightlyBaseCards({
    destinations,
    startDate: tripStartDate,
    endDate,
    sections,
  }).map((card) => {
    const stay =
      card.savedStayId === undefined
        ? undefined
        : stayById.get(card.savedStayId);
    return stay === undefined
      ? card
      : { ...card, coverKey: savedStayKey(stay) };
  });

  // 두 목록은 `saved-stays`·`bases`에서 나오므로 하나만 죽어도 골격이 없다 — 부분 표시를
  // 시도하면 상태 조합이 폭발한다.
  const loadFailed =
    savedStays.isError || bases.isError || tripLoad?.isError === true;
  const loading =
    savedStays.isPending || bases.isPending || tripLoad?.isPending === true;

  function resolveVariant(): Step2Variant {
    if (tripId === undefined) return 'notrip';
    if (loadFailed) return 'error';
    if (loading) return 'loading';
    // 저장 숙소 0 **그리고** 배정 0 일 때만 empty(S10). ⚠️ loading 뒤에 둔다 — 조회 중엔
    // savedStayList 가 [] 라도 empty 가 아니라 loading 이어야 한다(순서 급소, §3). 배정이 남아
    // 있으면(지정 후 저장 해제) empty 로 가리지 않고 박별 카드(default)를 그린다.
    if (savedStayList.length === 0 && assignments.length === 0) return 'empty';
    return 'default';
  }

  /** 카드 탭 → 그 밤의 시트를 연다. 새로 여는 밤마다 선택·실패·잠금을 비워 깨끗이 시작한다. */
  function openSheet(nightNumber: number): void {
    assignLock.release();
    setSheetEverOpened(true);
    setOpenNight(nightNumber);
    setSelectedSavedStayId(null);
    setAssignFailure(null);
  }

  function closeSheet(): void {
    assignLock.release();
    setOpenNight(null);
    setSelectedSavedStayId(null);
    setAssignFailure(null);
  }

  /** 지정 커밋 — 밤 ISO를 파생(★1)해 POST 인자를 만든다. 밤 ISO는 `NightlyBaseCard`에 없어
   * `startDate + (nightNumber-1)일`로 구한다(★계약②). `dateTo`는 체크아웃 배타라 밤+1일이다. */
  function handleAssign(): void {
    if (
      tripId === undefined ||
      startDate === undefined ||
      openNight === null ||
      selectedSavedStayId === null
    ) {
      return;
    }
    // 이미 지정이 날아가는 중이면 즉시 되돌린다(같은 틱 이중탭 차단). 성공은 closeSheet 가
    // 잠금까지 푼다. 실패는 시트를 유지해야 해 여기서 직접 푼다 — 안 풀면 실패 후 영구 잠김.
    if (assignLock.isHeld()) return;
    // TRIP-1235 AC-2 — 다시 누르는 순간 직전 실패를 걷는다. 끝나면 이 시도의 결과가 새로 뜬다.
    setAssignFailure(null);
    // AC-5 — 보내면 반드시 400 인 후보(서버가 모르는 낙관 id · 좌표 미확정 INV-U1-08)는 요청 없이 끝낸다.
    const chosen = savedStayList.find(
      (stay) => stay.savedStayId === selectedSavedStayId
    );
    // TRIP-1703 — 고른 뒤 주소가 지역 밖으로 판명된 숙소(응답 전 평면에서 골랐던 경우)는 요청 없이 끝낸다.
    // 선택은 지우지 않는다 — 지우면 [지정]이 꺼져 이 문구가 뜰 길이 없다.
    const outside =
      openCard !== undefined &&
      chosen !== undefined &&
      staySheetCandidates([chosen], stayAddresses, openCard.region).length ===
        0;
    if (
      outside ||
      isOptimisticSavedStayId(selectedSavedStayId) ||
      chosen?.coordConfirmed === false
    ) {
      setAssignFailure('permanent');
      return;
    }
    if (!assignLock.acquire()) return;
    const dateFrom = deriveEndDate(startDate, openNight - 1);
    const dateTo = deriveEndDate(startDate, openNight);
    assignBase.mutate(
      { tripId, data: { savedStayId: selectedSavedStayId, dateFrom, dateTo } },
      {
        onSuccess: () => {
          // TRIP-1013 #038 — 시트가 빠지는 순간 창을 다시 연다(응답이 400ms보다 늦어도 관통 차단).
          openPressGuardWindow();
          closeSheet();
        },
        onError: (error) => {
          assignLock.release();
          setAssignFailure(assignFailureOf(error));
        },
      }
    );
  }

  // 그 밤 카드가 있을 때만 시트를 마운트한다(`openNight`이 null이면 find가 undefined). 제목은
  // 카드 메타처럼 `{박수}박 · {지역}`, 날짜 라벨은 카드가 이미 요일을 붙여 낸 값을 그대로 쓴다.
  const variant = resolveVariant();
  // TRIP-1235 AC-4 — 얼굴이 error 면 시트를 그리지 않는다(실패 문구 시트가 error 얼굴을 덮지 않게).
  const openCard =
    variant === 'error'
      ? undefined
      : cards.find((card) => card.nightNumber === openNight);
  // TRIP-1703 — 주소가 확인돼 그 밤 지역 밖인 숙소는 후보에서 뺀다(평면·섹션 모두 이 목록). 안내 문구만
  // 거르기 전 목록으로 판정한다 — 걸러 넘기면 전부 지역 밖일 때 안내가 안 뜬다.
  const sheetStays = openCard
    ? staySheetCandidates(savedStayList, stayAddresses, openCard.region)
    : savedStayList;
  // TRIP-1074 — 섹션 판정용으로 이미 받은 주소에서 카드 동네 라벨(시군구)을 붙인다(새 요청 0). 평면
  // 목록(`candidates`)과 섹션(`section.candidates`)이 따로 그려지므로 둘 다 이 목록을 넘긴다.
  const candidates: StaySelectCandidate[] = sheetStays.map((stay) => {
    const address = stayAddresses[stay.savedStayId];
    const region =
      address?.status === 'known' ? sigunguLabel(address.address) : null;
    const coverKey = savedStayKey(stay);
    return region === null
      ? { ...stay, coverKey }
      : { ...stay, region, coverKey };
  });

  /** 둘러보기 — 지역을 실어 보낸다. 안 실으면 검색 화면이 기본값 '부산'을 연다(TRIP-1011 #037). */
  function browseStays(region: string | undefined): void {
    router.push(
      region === undefined
        ? '/stays'
        : `/stays?region=${encodeURIComponent(region)}`
    );
  }

  return (
    <>
      <TripWizardStep2Screen
        variant={variant}
        cards={cards}
        onPressCard={openSheet}
        onGenerate={onExit}
        onNoStayStart={onExit}
        onBrowseStays={() => browseStays(destinations[0]?.region)}
        onBack={onBack}
        onRetryAll={() => {
          void tripLoad?.refetch();
          void savedStays.refetch();
          void bases.refetch();
        }}
        onRestart={onRestart}
        onDone={onDone}
        curatedStays={
          curated === undefined ? undefined : (
            <CuratedStaysSection controller={curated} />
          )
        }
      />
      {openCard !== undefined ? (
        <StaySelectSheet
          title={`${openCard.nightNumber}번째 밤 · ${openCard.region}`}
          dateLabel={openCard.dateLabel}
          candidates={candidates}
          sections={
            staySheetSections(candidates, stayAddresses, openCard.region) ??
            undefined
          }
          regionNotice={staySheetRegionNotice(
            savedStayList,
            stayAddresses,
            openCard.region
          )}
          selectedSavedStayId={selectedSavedStayId}
          onSelect={(savedStayId) => setSelectedSavedStayId(savedStayId)}
          onBrowse={() => browseStays(openCard.region)}
          onAssign={guardPress(handleAssign)}
          assignPending={assignBase.isPending}
          assignFailure={assignFailure}
          onClose={closeSheet}
        />
      ) : null}
      {/* 제휴 고지 시트 — 화면 루트 형제(스크롤 안에 두면 그 내용에 갇힌다, TRIP-1580). */}
      {curated === undefined ? null : (
        <CuratedStaysSheet controller={curated} />
      )}
    </>
  );
}

/** TRIP-1235 — 지정 실패 갈래. 400 reason enum 이 계약에 없어 상태 코드로만 가른다(business-rules:124).
 * 400·404 는 다시 보내도 같은 답, 그 밖(응답 없음·5xx·401 갱신 실패)은 다시 해 볼 만하다. */
function assignFailureOf(error: unknown): AssignFailure {
  const status = isAxiosError(error) ? error.response?.status : undefined;
  return status === 400 || status === 404 ? 'permanent' : 'retryable';
}
