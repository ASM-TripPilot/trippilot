import type { ReactElement, ReactNode } from 'react';
import { useEffect, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useRouter } from 'expo-router';
import {
  InfoCircleGlyph,
  AlertCircleGlyph,
  BackChevronGlyph,
} from '@/shared/ui/glyphs';
import { goBackOr } from '@/shared/lib/goBackOr';
import { shellTabHref } from '@/shared/ui/BottomTabBar';

import { buildSlotKey } from '@/entities/itinerary-slot';
import { violationNotice } from '@/entities/itinerary-slot';
import { SlotStopCard } from '@/entities/itinerary-slot';
import { useSavedPlaces } from '@/features/save-place';
import { useTripBases } from '@/features/assign-trip-base';
import { useSavedStays } from '@/features/trip';
import {
  buildDraftDayTabs,
  buildDraftPins,
  formatDraftDayHeader,
  sheetMeta,
  sheetRowKeys,
} from '@/features/itinerary';
import {
  isConfirmLocked,
  resolvePlanMapCenter,
  resolvePlanState,
} from '@/features/itinerary';
import { timeBandLabel } from '@/entities/itinerary-slot';
import { resolveUnplacedNames } from '@/features/itinerary';
import { UnplacedMustVisitNotice } from '@/features/itinerary';
import { useConfirmItinerary } from '@/features/edit-itinerary';
import { useTripWizardStore } from '@/features/create-trip';
import {
  useGetTripsTripId,
  useGetTripsTripIdItinerary,
} from '@/shared/api/index.hooks';
import { isNotFound } from '@/shared/api';
import { useAccessToken } from '@/shared/api';
import { guardPress, openPressGuardWindow } from '@/shared/lib/pressGuard';
import { StateNotice, type StateNoticeAction } from '@/shared/ui/StateNotice';
import { useSeoulToday } from '@/shared/lib/useSeoulToday';
import { showToast } from '@/shared/ui/Toast';
import { SAVED_LIST_LOAD_FAILED_TOAST } from '@/shared/ui/savedListLoadToast';
import {
  CuratedStaysSection,
  CuratedStaysSheet,
  useCuratedStaysController,
} from '@/widgets/curated-stays';
import { DistanceConnector } from '@/widgets/map-sheet-shell';
import { MapSheetShell } from '@/widgets/map-sheet-shell';
import { SheetHeader } from '@/widgets/map-sheet-shell';

import { NoBaseNoticeCard } from './NoBaseNoticeCard';

/**
 * h25/h34 완성·확정 일정 배선(TRIP-299·300·354) — 두 조회를 잇는다. 시간표/지도 세그먼트
 * 토글은 제거됐다(TRIP-354 결정 D · 지도 상시 인라인) — 뷰 로컬 상태는 활성 날짜 하나뿐이다.
 *
 * 이 파일이 지는 책임 — 화면은 이 중 어느 것도 모른다:
 *  1. **헤더는 두 조회의 조립이다** — 제목·기간은 `GET /trips`, 곳 수는 `GET /itinerary` 슬롯 합계.
 *  2. **404 는 전면 실패가 아니라 별도 얼굴이다** — "일정이 아직 없다"(`isNotFound`)를 `notFound`
 *     로 갈라 `resolvePlanState` 의 우선순위가 실패 겹침을 정리한다(INV-4).
 *  3. **날짜 전환은 재조회를 유발하지 않는다** — 활성 날은 `useState` 라 쿼리 키가 그대로고, 캐시된
 *     쿼리는 리렌더에 다시 나가지 않는다. Zustand 는 pages 층 금지라 로컬 상태로 든다.
 *  4. **탈출구는 얼굴 전부에 있다**(TRIP-402) — 삭제된 여행(TRIP-1075)·loading·notFound·failed·listed 어디에 착지해도
 *     `handleBack` 을 공유하는 뒤로가기가 있고, 뒤로 갈 히스토리가 없으면(딥링크로 직접 진입)
 *     조용히 무동작하지 않고 일정 탭(`/itinerary`)으로 간다(침묵 no-op 금지 · INV-4). 빈 얼굴(notFound)은
 *     나갈 길 대신 "일정 만들기" 다음 행동도 준다.
 */

/** 탈출구 앱바 — loading·notFound·failed 얼굴 위에 얹는 뒤로가기 한 줄. `TimelineScreen`(listed)
 * 앱바와 같은 형태·같은 `itinerary-view-back` testID 를 쓴다 — 얼굴은 상호 배타라 한 번에 하나만
 * 렌더돼 testID 가 안 겹친다. */
function PlanAppBar({ onBack }: { onBack: () => void }): ReactElement {
  return (
    <View className="w-full flex-row items-center gap-[6px] bg-canvas pb-sm pl-md pr-lg pt-lg">
      <Pressable
        testID="itinerary-view-back"
        accessibilityRole="button"
        accessibilityLabel="뒤로"
        onPress={onBack}
        hitSlop={8}
      >
        <BackChevronGlyph />
      </Pressable>
    </View>
  );
}

function PlanFace({
  testID,
  icon,
  title,
  description,
  actions,
  onBack,
}: {
  testID: string;
  icon: ReactNode;
  title: string;
  description: string;
  actions: StateNoticeAction[];
  onBack: () => void;
}): ReactElement {
  return (
    <SafeAreaView edges={['top', 'bottom']} style={{ flex: 1 }}>
      <View className="flex-1 bg-canvas">
        <PlanAppBar onBack={onBack} />
        <View className="flex-1 items-center justify-center px-lg">
          <StateNotice
            testID={testID}
            icon={icon as ReactElement}
            title={title}
            description={description}
            actions={actions}
          />
        </View>
      </View>
    </SafeAreaView>
  );
}

/** 확정 실패 인라인 안내(INV-4 침묵 금지). 409 세 원인·404 를 상태코드로 구별 못 하므로 문구는
 * 원인 단정 없이 재시도를 안내한다 — 정확한 문구는 심판이 아니라 비-공백만 잠근다(02a §8). */
const CONFIRM_ERROR_NOTE =
  '일정을 확정하지 못했어요. 잠시 후 다시 시도해 주세요';
const CONFIRMED_TOAST = '일정이 확정됐어요';

/** h16 휴관 경고 문구(TRIP-801 D4 · 발명 display copy, 정본 부재). 트리거는 서버 신호
 * `openingHoursKnown === false` 이고, 문구는 이 상수다(요일 발명 금지 · 02a ★5). */
const OPENING_HOURS_WARNING = '휴관일 확인';

/** 고정 슬롯(숙소) 부제 — `{도착 시간대} · 숙소 · 변경 불가`(01b D3, 발명 display copy · h11 동형).
 * h14 숙소는 항상 저녁(21:00)이라 `timeBandLabel` 이 `저녁` 을 낸다(CoPickCompletePage 와 동형). */
function fixedSlotSubtitle(startAt: string): string {
  return `${timeBandLabel(startAt)} · 숙소 · 변경 불가`;
}

export function ItineraryPlanPage({
  tripId,
  from,
}: {
  tripId: string;
  /** 진입 출처 표식(TRIP-1237 a) — 'notification' 이면 오늘 일차로 열고 뒤로가기는 알림함(이전 화면)이다. */
  from?: string;
}): ReactElement {
  const fromNotification = from === 'notification';
  const router = useRouter();
  // null = 사용자가 아직 날짜를 안 골랐다 — 그동안은 알림 진입이면 오늘, 아니면 1일차(tabs 는 조회 뒤에야 생긴다).
  const [activeDayIndex, setActiveDayIndex] = useState<number | null>(null);
  const [confirmError, setConfirmError] = useState<string | null>(null);

  // 4얼굴 공통 뒤로가기. `router.canGoBack()` 은 expo-router 가 주는, 뒤로 갈 히스토리 유무를
  // boolean 으로 답하는 함수다 — 있으면 이전 화면으로, 없으면(딥링크로 직접 진입) 조용히
  // 무동작하지 않고 일정 탭으로 `replace`(현재 화면을 히스토리에 안 남김) 한다(침묵 no-op 금지 · INV-4).
  function handleBack(): void {
    // 확정(CONFIRMED) 얼굴은 생성/확정 흐름 스택으로 되돌아가지 않고 내 여행 목록으로 간다
    // (TRIP-505 AC-1). `/(tabs)/itinerary` 는 `GeneratingPage.tsx` 가 이미 쓰는 typedRoutes 통과
    // 목적지다. 그 외 얼굴은 `goBackOr` 로 뒤로 가거나 일정 탭으로 간다.
    if (itinerary.data?.status === 'CONFIRMED' && !fromNotification) {
      router.dismissTo('/(tabs)/itinerary'); // TRIP-1243 — replace 면 생성·확정 화면이 스택에 남는다
      return;
    }
    goBackOr(router, shellTabHref('itinerary'));
  }

  // 빈 얼굴(notFound)의 "일정 만들기" 다음 행동 — 방식 선택(h04)으로 push. 리포 동적 라우트 push
  // 관용구(객체 1인자, DraftPage·MethodPage 선례)로 tripId 를 경로 파라미터에 싣는다.
  function goCreate(): void {
    router.push({
      pathname: '/trips/[tripId]/itinerary/method',
      params: { tripId },
    });
  }

  // 완성/확정 일정 → h12 편집 진입(TRIP-482·801 AC-2). `goCreate` 의 동적 라우트 push 관용구(객체
  // 1인자)를 복제해 tripId 를 경로 파라미터에 싣는다. 셸은 라우팅을 모르므로 여기서 배선한다.
  // TRIP-1013 #057 수신 — '일정 저장하기'의 창 안이면 무시(두 CTA 갈래가 이 함수를 같이 쓴다).
  // TRIP-1233 — 보고 있는 날(칸 번호가 아니라 날짜)을 싣는다. h16 칸은 여행 기간 기준이라 편집기 칸
  // (일정 days 기준)과 어긋날 수 있어, 편집기가 자기 days 에서 이 날짜로 칸을 찾는다.
  const goEdit = guardPress((date: string): void => {
    router.push({
      pathname: '/trips/[tripId]/itinerary/edit',
      params: { tripId, date },
    });
  });

  const trip = useGetTripsTripId(tripId);
  const itinerary = useGetTripsTripIdItinerary(tripId);
  // TError=unknown 으로 열어 onError 의 error 를 axios 판정(isNotFound)에 그대로 태운다.
  // 캐시 쓰기·409 재조회는 공통 훅, 위저드 비우기는 형제 feature 라 콜백으로 넘긴다.
  // 이 여행의 위저드 세션은 확정으로 끝났다 — 다음 "여행 만들기"는 항상 새 세션이므로 드래프트(여행지·날짜·
  // 인원·예산·꼭 갈 곳 시드)를 전부 비운다. 위저드 진입 시점(`trips/new/_layout.tsx`)의 `resetMustVisits()`는
  // 시드 3필드만 지워 그 외 값이 다음 여행에 새어 들어가던 것을 막는다(BR-U1-33 왕복 보존은 이 지점 이전에만).
  const confirm = useConfirmItinerary(tripId, () =>
    useTripWizardStore.getState().reset()
  );

  function handleConfirm(): void {
    setConfirmError(null);
    confirm.mutate(
      { tripId },
      {
        onSuccess: () => {
          // TRIP-1013 #057 — CTA 가 '일정 수정'으로 바뀌는 순간 창을 다시 연다(응답이 400ms보다 늦어도 관통 차단).
          openPressGuardWindow();
          // 확정 알림은 성공 사건에서 1회만(TRIP-1047) — 재진입·재렌더·409 재조회 정합에선 안 뜬다.
          showToast({
            message: CONFIRMED_TOAST,
            testID: 'itinerary-confirmed-toast',
          });
        },
        // 재조회(409 만)는 공통 훅이 한다. 여기는 인라인 안내만으로 침묵을 깬다(TRIP-355).
        onError: () => {
          setConfirmError(CONFIRM_ERROR_NOTE);
        },
      }
    );
  }

  const days = itinerary.data?.days ?? [];
  const state = resolvePlanState({
    loading: trip.isPending || itinerary.isPending,
    notFound: isNotFound(itinerary.error),
    failed: trip.isError || itinerary.isError,
    days,
  });

  // TRIP-1094 — 넣지 못한 꼭 갈 곳은 여행 전체 단위라 일차 탭과 무관하다. 이름 조회는 미배치가 있고
  // 로그인일 때만(AC-13), 대기·실패·게스트면 서버 문구만 먼저 보인다(Q4 · INV-4). 훅이라 아래 조기 반환 앞에 둔다.
  const unplaced = itinerary.data?.unplacedMustVisits;
  // 구독으로 읽는다(TRIP-1364) — 렌더 중 `getAccessToken()` 은 컴파일러가 memo 해 로그인·로그아웃을 놓친다.
  const accessToken = useAccessToken();
  // 오늘(KST) — 상태로 들어 자정을 넘기면 바뀐다(TRIP-1364). 렌더 중 `seoulDate(new Date())` 는 마운트에 굳는다.
  const today = useSeoulToday();
  const { savedPlaces } = useSavedPlaces({
    isAuthed: accessToken !== null && (unplaced?.length ?? 0) > 0,
  });
  const unplacedRows = resolveUnplacedNames({ unplaced, savedPlaces });

  // TRIP-1275 — 좌표 장소가 하나도 없는 여행의 지도 중심 재료(거점엔 좌표가 없어 등록 숙소와 잇는다).
  // 지도 중심 폴백일 뿐이라 resolvePlanState 에 섞지 않는다 — 대기·실패해도 화면은 막히지 않는다.
  const bases = useTripBases(tripId);
  const savedStays = useSavedStays();

  // 시트 맨 아래 인기 숙소 줄 — 거점 유무와 관계없이 보인다(아웃바운드 src=itinerary, #2137). 일정이 있는 얼굴에서만 묻고,
  // 지역은 여행 첫 목적지(seq 최소 — 코드가 있으면 코드, 없으면 이름을 city 로, h15 와 같은 규칙)다. 인기 숙소엔 좌표가
  // 없어 "동선 근처"가 아니라 지역 인기 숙소라고 말한다. 목적지를 모르면 전체 보기도 숨긴다(지역 없는 목록으로 새지 않게).
  const destination =
    state.kind === 'listed'
      ? [...(trip.data?.destinations ?? [])].sort((a, b) => a.seq - b.seq)[0]
      : undefined;
  const curated = useCuratedStaysController({
    regionCode: destination?.regionCode ?? undefined,
    city: destination?.regionCode ? undefined : destination?.region,
    regionName: destination?.region,
    trip: trip.data && {
      checkin: trip.data.startDate,
      checkout: trip.data.endDate,
      adults: trip.data.party,
    },
    src: 'itinerary',
    variant: 'lane',
    showBrowseAll: destination !== undefined,
    title: destination && `${destination.region} 인기 숙소`,
    testIDPrefix: 'itinerary-plan-curated',
  });
  // TRIP-1754 — 인기 숙소 하트가 그려질 때만, 저장 목록 확정 실패가 켜지는 순간 토스트 1회(h15 선례).
  const curatedSavedListFailed =
    !curated.hidden && curated.savedListFailureConfirmed;
  useEffect(() => {
    if (curatedSavedListFailed) showToast(SAVED_LIST_LOAD_FAILED_TOAST);
  }, [curatedSavedListFailed]);

  // 여행 404(삭제)는 일정 조회와 무관하게 먼저 가른다 — 삭제된 여행은 일정도 404 라 notFound 가
  // 이기면 '일정 만들기'라는 거짓 다음 행동이 뜬다(INV-4). 캐시에 옛 trip.data 가 남아 있어도 오류로 판정.
  if (isNotFound(trip.error)) {
    return (
      <PlanFace
        testID="itinerary-view-trip-deleted"
        icon={<InfoCircleGlyph size={32} color="primaryText" />}
        title="삭제된 여행이에요"
        description="이 여행은 삭제되어 일정을 볼 수 없어요"
        onBack={handleBack}
        actions={[]}
      />
    );
  }

  if (state.kind === 'loading') {
    return (
      <SafeAreaView edges={['top', 'bottom']} style={{ flex: 1 }}>
        <View className="flex-1 bg-canvas">
          <PlanAppBar onBack={handleBack} />
        </View>
      </SafeAreaView>
    );
  }

  if (state.kind === 'notFound') {
    return (
      <PlanFace
        testID="itinerary-view-notfound"
        icon={<InfoCircleGlyph size={32} color="primaryText" />}
        title="아직 완성된 일정이 없어요"
        description="일정을 만들면 여기에서 볼 수 있어요"
        onBack={handleBack}
        actions={[
          {
            testID: 'itinerary-plan-create-cta',
            label: '일정 만들기',
            variant: 'filled',
            onPress: goCreate,
          },
        ]}
      />
    );
  }

  if (state.kind === 'failed') {
    return (
      <PlanFace
        testID="itinerary-view-failed"
        icon={<AlertCircleGlyph size={32} />}
        title="일정을 불러오지 못했어요"
        description="네트워크를 확인하고 다시 시도해주세요"
        onBack={handleBack}
        actions={[]}
      />
    );
  }

  // listed(완성/확정) — 전면 지도 + 3스냅 시트 셸. CONFIRMED(h16)·PLANNED(h14) 둘 다 이 셸을 조립한다
  // (TRIP-801 계약 플립 — CONFIRMED 도 옛 `TimelineScreen` 대신 셸로 갈아끼웠다). `features→widgets`
  // 상향 참조 금지라 셸 조립은 페이지가 진다(h07/h08 `DraftPage`·h11 `CoPickCompletePage` 선례). 두
  // 얼굴의 차이("확정됨" meta 접두·휴관 경고·CTA 2버튼)는 `isConfirmed` 하나로 갈린다. 탭·
  // 날짜·일차는 여행 기간(`buildDraftDayTabs`)에서 나오고 선택 날짜는 로컬 `activeDayIndex` 로 든다.
  const isConfirmed = itinerary.data?.status === 'CONFIRMED';
  const tabs = buildDraftDayTabs({
    startDate: trip.data?.startDate ?? '',
    endDate: trip.data?.endDate ?? '',
    days: state.days,
  });
  const todayIndex = fromNotification
    ? tabs.findIndex((tab) => tab.date === today)
    : -1;
  const wantedDayIndex = activeDayIndex ?? Math.max(todayIndex, 0);
  const selectedDayIndex =
    wantedDayIndex >= 0 && wantedDayIndex < tabs.length ? wantedDayIndex : 0;
  const selectedTab = tabs[selectedDayIndex];
  const selectedDate = selectedTab?.date ?? '';
  const selectedDayNumber = selectedTab?.dayNumber ?? 1;

  const slots =
    state.days.find((day) => day.date === selectedDate)?.slots ?? [];
  const pins = buildDraftPins(slots);
  const center = resolvePlanMapCenter({
    days: state.days,
    selectedDate,
    bases: bases.data,
    stays: savedStays.data,
  });

  // meta = "[확정됨 · ]N곳[ · X.Xkm]". N 은 **선택일 슬롯 중 고정 숙소를 뺀 수**(01b D3 —
  // totalPlaces·coPickProgress 재사용 금지 · 숙소 판정은 아래 `hasBase` 의 슬롯 항과 같다, TRIP-1234 R3-03).
  // km·접힘 규칙은 `sheetMeta`(01b D3·D5 · TRIP-1110 INV-4), 확정(h16)이면 "확정됨 · " 접두(TRIP-801 AC-3).
  const meta = sheetMeta(slots, {
    count: 'excludeFixedStay',
    km: true,
    confirmed: isConfirmed,
  });

  // 거점 없음 판정(01b D4) — 선택일 슬롯의 고정 숙소 **또는** 그날 밤을 덮는 거점 배정(TRIP-1704: j01 방문 기록
  // `deriveStayAttribution` 과 같은 근거·같은 구간 dateFrom ≤ D < dateTo — 체크아웃일은 덮지 않는다, 종전처럼 그날 밤
  // 숙소가 없으면 안내가 뜬다). 거점 조회 대기 중이면 슬롯 판정만 남는다(종전 동작).
  const hasBase =
    slots.some((slot) => slot.isFixed && slot.category === '숙소') ||
    (bases.data ?? []).some(
      (base) => base.dateFrom <= selectedDate && selectedDate < base.dateTo
    );
  // 거점 안내는 세 갈래다(INV-4): 결과를 아는 경우(200 목록·404)만 「없어요」, 404 아닌 실패가 한 번이라도 났으면
  // 「확인하지 못했어요」, 아직 첫 응답 전이면 아무것도 안 띄운다. 다시 시도 중엔 error 가 비어 isError 가 꺼지므로
  // 누적 실패 횟수(errorUpdateCount)로 실패 얼굴을 붙든다.
  const baseNotice: 'none' | 'unknown' | null = hasBase
    ? null
    : bases.data !== undefined || isNotFound(bases.error)
      ? 'none'
      : bases.isError || bases.errorUpdateCount > 0
        ? 'unknown'
        : null;

  return (
    <>
      <MapSheetShell
        center={center}
        pins={pins}
        fitPins
        // TRIP-1204 — 시트가 열린 채로도 손가락 확대·이동(셸 기본은 열림=잠금). 6-b 실기 전용.
        mapViewOnly={false}
        days={tabs.map((tab) => ({ label: `${tab.dayNumber}일차` }))}
        selectedDayIndex={selectedDayIndex}
        onSelectDay={setActiveDayIndex}
        onBack={handleBack}
        // 확정(h16)은 상단 뒤로 버튼 대신 하단 [돌아가기] CTA 로 일정 탭에 간다.
        hideBack={isConfirmed}
        header={
          <SheetHeader
            title={trip.data?.title ?? ''}
            dayLabel={`${selectedDayNumber}일차`}
            dateLabel={formatDraftDayHeader(selectedDate)}
            meta={meta}
            metaBelow={isConfirmed}
          />
        }
        // 확정(h16)은 읽기전용이라 [일정 수정](h12)·[돌아가기](일정 탭) 2버튼. 미확정(h14)은
        // [일정 저장하기] 1버튼 — PARTIAL(생성 중)이면 확정을 예방 잠근다(계약 409 의 클라 사본 · 01b D6).
        // 공유 카드(j06) 진입은 여기서 뺐다(사용자 결정) — 여행 요약(j04)에서 들어간다.
        cta={
          isConfirmed
            ? [
                {
                  label: '일정 수정',
                  variant: 'outline',
                  onPress: () => goEdit(selectedDate),
                },
                {
                  label: '돌아가기',
                  variant: 'primary',
                  onPress: guardPress(handleBack),
                },
              ]
            : [
                {
                  label: '일정 확정하기',
                  variant: 'primary',
                  // TRIP-1013 #057 — '일정 저장하기'가 창을 열고, 창 안의 '일정 수정'(위 두 갈래)은 무시된다.
                  onPress: guardPress(handleConfirm),
                  // TRIP-1688 FV-TAP-01 — 요청 중엔 잠근다. 확정 응답이 창(400ms)보다 늦으면 가드만으로는 다시 누른 탭이
                  // POST 를 또 보내고, 그 409 가 확정된 화면에 실패 안내를 남긴다. 창 안(첫 렌더 전)은 가드가, 그 뒤는 이 비활성이 막는다.
                  disabled:
                    isConfirmLocked(itinerary.data?.generationState) ||
                    confirm.isPending,
                },
              ]
        }
      >
        <View className="gap-md px-lg pb-2xl pt-xs">
          {/* 확정 실패는 셸 안에서 침묵하지 않는다(INV-4) — 옛 TimelineScreen 이 그리던 testID 를 계승. */}
          {confirmError !== null ? (
            <View
              testID="itinerary-confirm-error"
              className="rounded-card border border-hairline bg-primary-pale px-md py-sm"
            >
              <Text className="font-noto text-label text-primary-text">
                {confirmError}
              </Text>
            </View>
          ) : null}
          <UnplacedMustVisitNotice rows={unplacedRows} />
          {slots.flatMap((slot, index) => {
            // 전 슬롯 검증 시각 칩(BR-U3-07 · 01b D3). 비고정=범위(en-dash U+2013), 고정 숙소=단일 시각.
            const timeLabel = slot.isFixed
              ? slot.startAt.slice(0, 5)
              : `${slot.startAt.slice(0, 5)}–${slot.endAt.slice(0, 5)}`;
            const items: ReactElement[] = [
              <SlotStopCard
                // 순번을 섞는다 — 같은 날 같은 장소 2회(BR-U2-04 위반 데이터, TRIP-1296)면 poiId 만으론 겹친다. 끌어 옮기지 않는 목록이라 순번 key 가 안전하다.
                key={sheetRowKeys(index, slot.poiId).card}
                slot={slot}
                date={selectedDate}
                index={index}
                timeLabel={timeLabel}
                fixed={slot.isFixed}
                subtitle={
                  // "…· 숙소 · 변경 불가" 부제는 **고정 숙소**에만(거점없음 판정 hasBase 의 슬롯 항과
                  // 같은 isFixed&&숙소 정의). 시각 고정 must-visit(비숙소)까지 붙이면 미술관을 "숙소"로
                  // 오표기한다(5-b 경고-1). 고정 비숙소는 부제 없음(정본 카피 부재).
                  slot.isFixed && slot.category === '숙소'
                    ? fixedSlotSubtitle(slot.startAt)
                    : undefined
                }
                // 휴관 경고는 확정(h16)에서 서버 신호 `openingHoursKnown === false` 일 때만(TRIP-801 D4·
                // AC-4). 문구는 상수(요일 발명 금지). true/null/undefined·미확정 얼굴은 미주입=미렌더.
                warning={
                  isConfirmed && slot.openingHoursKnown === false
                    ? OPENING_HOURS_WARNING
                    : undefined
                }
                // 위반은 휴관 경고와 달리 확정 여부로 가르지 않는다 — 데이터가 정한다(BR-U3-13 · TRIP-1008 Q3).
                violation={violationNotice(slot)}
              />,
            ];
            if (index < slots.length - 1) {
              const nextSlot = slots[index + 1];
              items.push(
                <DistanceConnector
                  key={sheetRowKeys(index, slot.poiId).conn}
                  slotKey={buildSlotKey(selectedDate, slot.poiId)}
                  distanceRange={nextSlot.distanceRange}
                />
              );
            }
            return items;
          })}
          {/* 거점 없음 안내 카드(01b D4) — 시트 children 말미. h15 링크는 숨겼다(TRIP-1428 · 카드 머리 주석). */}
          {baseNotice === null ? null : (
            <NoBaseNoticeCard
              unknown={baseNotice === 'unknown'}
              onRetry={() => {
                void bases.refetch();
              }}
            />
          )}
          <CuratedStaysSection controller={curated} />
        </View>
      </MapSheetShell>
      {/* 제휴 고지 시트는 셸 밖 화면 루트 형제 — 셸 시트 안에 두면 그 내용에 갇힌다(TRIP-1580). */}
      <CuratedStaysSheet controller={curated} />
    </>
  );
}
