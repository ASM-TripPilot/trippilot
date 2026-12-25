import type { ReactElement } from 'react';
import { useEffect, useState } from 'react';
import { useLocalSearchParams, useRouter } from 'expo-router';

import type { Place, StayItem } from '@/shared/api/index.schemas';
import { guardPress } from '@/shared/lib/pressGuard';
import { SAVED_LIST_LOAD_FAILED_TOAST } from '@/shared/ui/savedListLoadToast';
import { showToast } from '@/shared/ui/Toast';
import { formatPrice } from '@/entities/stay';
import { orderLanePlaces } from '@/entities/place';
import { SERVICE_REGIONS } from '@/entities/trip';
import { addressInRegion } from '@/features/trip/index.view';
import { stayKey } from '@/features/save-stay';
import { useSavedStays } from '@/features/save-stay';
import { useStaySearch } from '@/features/stay';
import { usePlaceSaveToggle } from '@/features/save-place';
import {
  PLACE_LANE_STALE_TIME,
  useMultiRegionPlaces,
  useRegions,
} from '@/features/explore';
import { useSavedPlaces } from '@/features/save-place';
import { regionPickerHref } from '@/features/explore';
import { useGetPlaces } from '@/shared/api/index.hooks';
import { openNewTripWizard } from '@/features/create-trip';
import {
  CuratedStaysSection,
  CuratedStaysSheet,
  useCuratedStaysController,
  type CuratedStaysController,
} from '@/widgets/curated-stays';
import { filterBySido } from '../model/sidoFilter';
import {
  ExploreLandingScreen,
  type ExploreLandingScreenProps,
  type PlaceCardVM,
  type StayCardVM,
} from './ExploreLandingScreen';

/**
 * 탐색 page — 죽은 껍데기가 아니라 d01 탐색 랜딩(US-EXPL-01)을 배선한다. 라우트 `(tabs)/explore.tsx`
 * 는 이 page 를 꽂기만 한다(TRIP-1142).
 *
 * 왜 page 가 훅을 무는가: 랜딩 화면(`ExploreLandingScreen`)은 `features/explore` 라
 * `@/features/stay` import·훅·zustand 를 두지 않는 순수 프레젠테이션이다. 그래서 조회 두 개(`useStaySearch`·`useSavedPlaces`)와
 * `formatPrice`/`stayKey` 카드 매핑, 그리고 숙소 담기 하트(`useSavedStays`) 배선은 스캔 밖인
 * 이 page 가 진다 — `itinerary.tsx` 승격과 동형(브리프 §0-1).
 *
 * 검색창 탭 → `regionPickerHref('explore')`(입력 불가 진입 버튼 — 여행지 선택 정본으로 진입,
 * TRIP-499 통합검색 은퇴) · 모두 보기 → `/stays?region={레인 지역}`(첫 카드 지역을 실어 부산 폴백 회피) ·
 * 담은 곳 saved-menu FAB(TRIP-494) → 펼치면 담은 장소 `/explore/saved-places`(d02) · 저장한 숙소
 * `/stays/saved`(e04), 0곳이어도 유지 — TRIP-448 계승). 구획별 독립 쿼리라 숙소 레인 실패가
 * 나머지 구획을 안 죽인다(INV-4).
 *
 * 지역 필터(TRIP-1105): 지역 선택(purpose=explore)이 `region`(지역 **코드**) 파라미터를 싣고 이 탭으로
 * 돌아온다(옛 목적지 상세 화면을 합쳤다 — 진짜 탭바라 진입 경로와 상관없이 '탐색'이 켜진다). 두 조회는
 * **이름** 기반 서버 파라미터라, 이름은 `useRegions()` 캐시에서 코드로 역인덱스하고 풀리기 전엔 조회를
 * 꺼 둔다(코드 문자열을 region 에 실으면 아무 것도 안 걸린다). 꺼진 쿼리는 영원히 대기라, 카탈로그
 * 실패·코드 없음은 로딩이 아니라 재시도(카탈로그 재조회)로 드러낸다(INV-4). `useRegions` 는 필터 자식
 * 에서만 부른다 — 필터 없는 d01 은 카탈로그 조회를 태우지 않는다. 칩 ✕ 는 `setParams` 로 region 을 비운다.
 *
 * 담기 하트(TRIP-447): 탐색 탭은 (tabs) 라 로그인 뒤에만 열린다(SplashGate HOME 가드) — 게스트
 * 분기(로그인 유도) 없이 담기 훅에 로그인 상태를 넘긴다(TRIP-1164). 숙소 담기는 `SavableStayLane` 이 진다.
 *
 * 인기 숙소 레인(TRIP-1580): 지역 필터(코드)가 있으면 그 코드로 인기 숙소를 묻고, 카드가 오면 숙소 레인을
 * 인기 숙소 줄(카드만 — 전체 보기 버튼 없음)로 바꾼다. 비었거나 아직 오는 중·실패면 지금 레인 그대로.
 * 제휴 시트는 스크롤 밖 화면 루트 형제로 둔다(gorhom 시트는 부모를 채운다).
 */

type LandingBase = Pick<
  ExploreLandingScreenProps,
  | 'heading'
  | 'onPressSearch'
  | 'onPressPlaces'
  | 'onPressCreateTrip'
  | 'isLoading'
  | 'regionFilter'
  | 'placeLane'
  | 'savedMenu'
  | 'curatedStayLane'
> & {
  stayLane: Pick<
    ExploreLandingScreenProps['stayLane'],
    'error' | 'cards' | 'onRetry' | 'onSeeAll' | 'onPressCard'
  >;
};

// 가볼 곳 가로 레인에 그릴 카드 수 = 지역 필터 갈래가 서버에 요청할 limit(TRIP-500). 레인 개수와 요청 개수의
// 단일 출처. 전국 갈래는 서비스 지역을 지역당 200곳 받아(홈과 같은 쿼리 키) 이만큼 골라 그린다(TRIP-1432·1807).
const PLACE_LANE_LIMIT = 8;

// 홈 장소 레인과 같은 배열·순서 — 홈이 여행 없음 얼굴일 때 같은 쿼리 키라 홈에서 받은 응답을 그대로 쓴다(TRIP-1432).
// 홈이 여행 중 얼굴이면 키가 달라 공유하지 않는다(TRIP-1713).
const SERVICE_REGION_NAMES = SERVICE_REGIONS.map((r) => r.name);

/** 주소가 서비스 지역 안인가 — 주소를 모르면 밖으로 본다(fail-closed, 지역 필터의 fail-open 과 반대). */
function inServiceRegion(item: StayItem): boolean {
  const address = item.address;
  return (
    address != null &&
    SERVICE_REGION_NAMES.some((name) => addressInRegion(address, name))
  );
}

/** 레인 한 칸의 조회 결과 — 전국·지역 필터 두 조회 모양을 한 모양으로 편다. */
interface LaneQuery<T> {
  items: T[];
  isPending: boolean;
  isError: boolean;
  refetch: () => void;
}

/** 지역 필터 상태(TRIP-1105). `regionName` 은 카탈로그에서 풀린 이름(없으면 미해결). */
interface RegionFilter {
  label: string;
  regionName: string | undefined;
  regionCode: string;
  /** 카탈로그 행의 시도 — '모두 보기'가 e02 시도 거르기에 넘긴다(TRIP-1300). */
  sido: string | undefined;
}

export function ExploreLandingPage(): ReactElement {
  const { region } = useLocalSearchParams<{ region?: string }>();
  // 피커의 `dismissTo` 는 이 탭을 재마운트하지 않고 params 만 바꿔 넣는다(traps-explore) — 지역이
  // 바뀌거나 비워지면 key 로 본문을 새로 만들어 이전 지역의 배너·대기 표식·saved-menu 열림을 버린다.
  return region ? (
    <RegionExplore key={region} regionCode={region} />
  ) : (
    <NationwideExplore key="" />
  );
}

/**
 * 필터 없는 d01 — 서비스 지역만 보인다(TRIP-1432·1807). 전국 이름순 앞쪽은 지역 밖(대구…)이었다.
 * 장소: 서비스 지역 병렬 조회(한 곳 실패는 받은 곳으로 채움) → 사진 먼저·지역 번갈아 8장.
 * 숙소: 요청은 전국 1회 그대로, 응답을 주소로 서비스 지역만 남긴다(지역별 조회는 수십 배라 안 함 — TRIP-1432 브리프 Q6).
 */
function NationwideExplore(): ReactElement {
  const stay = useStaySearch();
  const places = useMultiRegionPlaces(SERVICE_REGION_NAMES, undefined, {
    staleTime: PLACE_LANE_STALE_TIME,
  });
  return (
    <ExploreLanding
      stay={{
        items: (stay.data?.items ?? []).filter(inServiceRegion),
        isPending: stay.isPending,
        isError: stay.isError,
        refetch: () => void stay.refetch(),
      }}
      places={{
        items: orderLanePlaces(places.items).slice(0, PLACE_LANE_LIMIT),
        isPending: places.isPending,
        isError: places.isError,
        refetch: () => void places.refetch(),
      }}
    />
  );
}

/** 지역 필터 d01(TRIP-1105) — 코드 → 이름 역인덱스 후 이름으로 두 조회를 켠다. */
function RegionExplore({ regionCode }: { regionCode: string }): ReactElement {
  const regions = useRegions();
  // 행은 코드로 찾는다 — 이름(`강서구`)은 서울·부산에 둘이라 시도를 잘못 집는다(TRIP-1300).
  const row = regions.data?.find((r) => r.regionCode === regionCode);
  const regionName = row?.name;
  const enabled = regionName !== undefined;
  // 인기 숙소는 카탈로그 코드 그대로 묻는다(이름을 기다리지 않는다 — 계약이 코드를 받는다).
  const curated = useCuratedStaysController({
    regionCode,
    src: 'explore',
    variant: 'lane',
    showBrowseAll: false,
  });
  const stay = useStaySearch({ region: regionName }, { enabled });
  // 코드를 함께 실어 동명 시군구(경남·강원 고성군)를 서버에서 가른다(TRIP-1809). 이름은 옛 서버 호환으로 남긴다.
  const places = useGetPlaces(
    { region: regionName, regionCode, limit: PLACE_LANE_LIMIT },
    { query: { enabled } }
  );

  // 이름이 안 풀렸으면 꺼진 조회 대신 카탈로그 상태로 두 레인을 채운다: 조회 중 → 로딩, 실패·코드
  // 없음 → 재시도(카탈로그 재조회). 꺼진 쿼리의 영원한 isPending 을 그대로 쓰면 스켈레톤이 안 끝난다.
  const unresolved = {
    items: [],
    isPending: regions.isPending,
    isError: !regions.isPending,
    refetch: () => void regions.refetch(),
  };

  return (
    <ExploreLanding
      curated={curated}
      filter={{
        label: regionName ?? regionCode,
        regionName,
        regionCode,
        sido: row?.sidoName,
      }}
      stay={
        enabled
          ? {
              // 서버는 이름으로 동명 구를 합쳐 준다 — 요청은 이름 그대로 두고 응답을 시도로 거른다(TRIP-1300).
              items: filterBySido(stay.data?.items ?? [], row?.sidoName),
              isPending: stay.isPending,
              isError: stay.isError,
              refetch: () => void stay.refetch(),
            }
          : unresolved
      }
      places={
        enabled
          ? {
              items: places.data?.items ?? [],
              isPending: places.isPending,
              isError: places.isError,
              refetch: () => void places.refetch(),
            }
          : unresolved
      }
    />
  );
}

/** d01 공통 배선 — 담기 하트·FAB·카드·모두 보기. 전국·지역 필터가 같은 한 벌을 쓴다. */
function ExploreLanding({
  stay,
  places,
  filter,
  curated,
}: {
  stay: LaneQuery<StayItem>;
  places: LaneQuery<Place>;
  filter?: RegionFilter;
  /** 지역 필터일 때만 — 전국 d01 은 인기 숙소를 묻지 않는다. */
  curated?: CuratedStaysController;
}): ReactElement {
  const router = useRouter();
  const savedPlaces = useSavedPlaces({ isAuthed: true });
  const { savedPoiIds } = savedPlaces;
  // TRIP-1754 — 확정 실패가 켜지는 순간 토스트 1회(옛 훅 목은 필드가 없어 실패 아님). 숙소 쪽은 SavableStayLane 이 건다.
  const placesListFailed = Boolean(savedPlaces.loadFailureConfirmed);
  useEffect(() => {
    if (placesListFailed) showToast(SAVED_LIST_LOAD_FAILED_TOAST);
  }, [placesListFailed]);
  // 장소 담기 하트(TRIP-1049) — base.placeLane 으로 내린다.
  const placeSave = usePlaceSaveToggle({
    isAuthed: true,
    savedPoiIds,
    save: savedPlaces.save,
    remove: savedPlaces.remove,
    places: places.items,
    onRequireLogin: () => {},
  });

  // 담은 곳 saved-menu 열림 상태(TRIP-494) — 순수 화면이 useState 0건이라 page 가 소유해
  // 화면에 내린다(sheet 열림을 페이지가 쥐는 선례와 동형).
  const [savedMenuOpen, setSavedMenuOpen] = useState(false);

  // 가볼 곳 레인(TRIP-470) — 앞쪽 소수만(가로 레인이라 전량 필요 없음). 카드 press → d06.
  // 서버가 이미 limit 으로 잘라 주므로 slice 는 방어선(서버가 limit 을 무시해도 레인 개수 고정).
  const placeCards: PlaceCardVM[] = places.items
    .slice(0, PLACE_LANE_LIMIT)
    .map((place) => ({
      poiId: place.poiId,
      name: place.nameKo,
      region: place.region ?? '',
      imageUrl: place.imageUrl ?? null,
      imageLicense: place.imageLicense,
      category: place.category,
    }));

  const items = stay.items;
  const cards: StayCardVM[] = items.map((item) => ({
    key: stayKey(item),
    name: item.name,
    region: item.region,
    // 스냅숏이 없으면 줄을 그리지 않는다(TRIP-1577 — 「가격 미확인」 폐기, 인기 숙소 카드와 같은 모양).
    priceText: item.price == null ? undefined : formatPrice(item.price),
  }));

  // "모두 보기"가 실어 보낼 지역 — 필터 중이면 필터 지역 이름, 아니면 레인 첫 카드의 지역(TRIP-412).
  // 없으면 지역 없이 push 하고 착지 화면의 폴백에 맡긴다. 지역을 실어야 부산 폴백(빈 목록)에 안 걸린다.
  const laneRegion = filter ? filter.regionName : items[0]?.region;

  const base: LandingBase = {
    heading: {
      title: '무엇을 둘러볼까요?',
      subtitle: '숙소·장소를 둘러보고 담아요',
    },
    onPressSearch: () => router.push(regionPickerHref('explore')),
    // "가볼 곳" 진입점 → d04 장소 목록(TRIP-453 entry 2).
    // 필터 중이면 그 지역 이름을 싣는다(TRIP-1105 Q7) — 빈 레인 폴백도 같은 콜백이다.
    onPressPlaces: () =>
      router.push(
        filter?.regionName
          ? `/explore/places?region=${encodeURIComponent(filter.regionName)}&regionCode=${encodeURIComponent(filter.regionCode)}`
          : '/explore/places'
      ),
    // ＋ 여행 만들기 FAB → g01 위저드(TRIP-703). 화면은 순수 뷰라 라우터를 모르므로 목적지를
    // 여기(page)가 잇는다.
    // 새 여행 진입이라 직전 드래프트를 이동 전에 비운다(TRIP-1012 #074). 연타는 한 번만(TRIP-1775).
    onPressCreateTrip: guardPress(() => {
      openNewTripWizard(router);
    }),
    // 조회 대기 얼굴(TRIP-704) — 숙소·장소 둘 중 하나라도 첫 조회 중이면 로딩 스켈레톤을 보인다.
    isLoading: stay.isPending || places.isPending,
    // 지역 필터 칩(TRIP-1105) — ✕ 는 URL 의 region 을 비운다(키를 직접 실어야 지워진다). 비워지면
    // page 가 key 로 전국 d01 을 새로 그린다.
    regionFilter: filter && {
      label: filter.label,
      onClear: () => router.setParams({ region: undefined }),
    },
    // 가볼 곳 가로 레인(TRIP-470) — 카드 press → d06 상세.
    placeLane: {
      error: places.isError,
      cards: placeCards,
      onRetry: places.refetch,
      onPressCard: (poiId) => router.push(`/explore/places/${poiId}`),
      savedPoiIds,
      ...placeSave,
    },
    stayLane: {
      error: stay.isError,
      cards,
      onRetry: stay.refetch,
      // TRIP-1013 #012 — 연타의 두 번째 탭이 숙소 검색의 첫 카드를 관통하지 않게 창을 연다
      // (옛 목적지 상세에서 이관, TRIP-1105).
      // 필터 중이면 피커(숙소 목적)와 같은 모양으로 코드·시도를 실어 e02 도 동명 구를 거르게 한다(TRIP-1300).
      onSeeAll: guardPress(() =>
        router.push(
          filter?.regionName
            ? {
                pathname: '/stays',
                params: {
                  region: filter.regionName,
                  regionCode: filter.regionCode,
                  sido: filter.sido,
                },
              }
            : laneRegion
              ? `/stays?region=${encodeURIComponent(laneRegion)}`
              : '/stays'
        )
      ),
      // 카드 탭(TRIP-457 AC-6) — 화면은 card VM 만 올린다(순수 뷰, `@/features/stay` import 금지).
      // page 가 key 로 원본 StayItem 을 역조회해 상세로 push 한다(객체형·raw stayKey 만 — 상세가
      // GET /stays/{stayId} 로 스스로 조회, TRIP-940. expo-router 자동 인코딩, 수동 encode 금지 ★F-3). 하트 press 는 이 콜백을 안 부른다(★F-4).
      onPressCard: (card) => {
        const item = items.find((it) => stayKey(it) === card.key);
        if (item) {
          router.push({
            pathname: '/stays/[stayId]',
            params: { stayId: card.key, src: 'explore' },
          });
        }
      },
    },
    // 인기 숙소가 왔을 때만 레인을 바꾼다 — 숨김(로딩·실패·빈 목록)이면 지금 레인 그대로(TRIP-1580).
    curatedStayLane:
      curated && !curated.hidden ? (
        <CuratedStaysSection controller={curated} />
      ) : undefined,
    // 담은 곳 saved-menu FAB(TRIP-494) — 하트 FAB 을 누르면 두 미니 FAB 으로 펼쳐진다:
    // 담은 장소→d02(/explore/saved-places) · 저장한 숙소→e04(/stays/saved). 미니 press 는
    // 메뉴를 닫고 이동한다. 0곳이어도 FAB 은 유지돼 d02/e04 빈 상태로 간다(TRIP-448 계승).
    savedMenu: {
      open: savedMenuOpen,
      // null = 목록을 못 받아 모름 — 접근성 라벨이 `0곳` 으로 읽히지 않게(TRIP-1754)
      savedCount: savedPlaces.loadFailed ? null : savedPoiIds.length,
      onToggle: () => setSavedMenuOpen((v) => !v),
      onPressSavedPlaces: () => {
        setSavedMenuOpen(false);
        router.push('/explore/saved-places');
      },
      onPressSavedStays: () => {
        setSavedMenuOpen(false);
        router.push('/stays/saved');
      },
    },
  };

  return (
    <>
      <SavableStayLane base={base} items={items} />
      {curated ? <CuratedStaysSheet controller={curated} /> : null}
    </>
  );
}

/**
 * 숙소 담기 배선. `useSavedStays`(TRIP-417)를 물어 담김 집합·대기 집합·실패를 조립해 stayLane 에
 * 얹는다 — `attemptToggle`·pendingKeys 형태는 `StaySearchPage`(TRIP-417) 선례를 그대로 계승한다.
 */
function SavableStayLane({
  base,
  items,
}: {
  base: LandingBase;
  items: StayItem[];
}): ReactElement {
  const { isSaved, save, remove, savedKeys, loadFailureConfirmed } =
    useSavedStays({
      isAuthed: true,
    });
  const staysListFailed = Boolean(loadFailureConfirmed);
  useEffect(() => {
    if (staysListFailed) showToast(SAVED_LIST_LOAD_FAILED_TOAST);
  }, [staysListFailed]);
  const [pendingKeys, setPendingKeys] = useState<string[]>([]);
  const [saveError, setSaveError] = useState(false);

  async function attemptToggle(item: StayItem): Promise<void> {
    setSaveError(false);
    const key = stayKey(item);
    setPendingKeys((keys) => [...keys, key]);
    const outcome = isSaved(key) ? await remove(item) : await save(item);
    setPendingKeys((keys) => keys.filter((k) => k !== key));

    // 로그인 사용자라 unauthenticated 는 안 온다 — 남은 실패(404·network·saved-id-unknown)는
    // 침묵하지 않고 배너로 알린다(INV-4). 배너는 다음 하트 press(attemptToggle 첫 줄)로 소멸.
    if (outcome.kind === 'failed') {
      setSaveError(true);
    }
  }

  return (
    <ExploreLandingScreen
      {...base}
      stayLane={{
        ...base.stayLane,
        savedKeys,
        pendingKeys,
        onToggleSave: (card) => {
          const item = items.find((it) => stayKey(it) === card.key);
          if (item) void attemptToggle(item);
        },
        saveError,
        onDismissSaveError: () => setSaveError(false),
      }}
    />
  );
}
