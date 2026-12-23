import { http, HttpResponse } from 'msw';
import { QueryClientProvider } from '@tanstack/react-query';
import {
  act,
  render,
  screen,
  waitFor,
  fireEvent,
  within,
} from '@testing-library/react-native';
import { BASE } from '@/test-support/apiBase';
import { createGate, createHitLog } from '@/test-support/mswHookHarness';
import {
  createGcZeroWrapper,
  createWrapper,
  newTestQueryClient,
} from '@/test-support/queryRender';
import { getGetSavedStaysQueryKey } from '@/shared/api/index.hooks';
import { server } from '@/mocks/server';
import { StaySearchPage } from './StaySearchPage';
import type {
  CuratedStay,
  StayItem,
  SavedStay,
} from '@/shared/api/index.schemas';
import { resetPressGuard } from '@/shared/lib/pressGuard';
import { regionPickerHref } from '@/features/explore';
import {
  clearAccessToken,
  setAccessToken,
  getAccessToken,
} from '@/shared/api/tokenManager';
import { PRICE_BUCKETS, type PriceBucketId } from '../model/priceRangeFilter';
import * as Linking from 'expo-linking';
import { routerSpies } from '@/test-support/expoRouterMock';
import { resetToast, WithToastHost } from '@/test-support/toastHarness';

/**
 * e02 숙소 검색 — StaySearchPage 배선 통합 테스트(msw 로 실제 나간 요청을 본다).
 *
 * 한 파일로 합친 기록(TRIP-1148): 옛 `StaySearchPage{,.cardNav,.emptyCta,.fab,.filter,.priceFilter,.save,.states}
 * .integration.test.tsx` 8개를 각자의 바깥 describe 하나로 옮겼다. 옛 파일의 상수·헬퍼·beforeEach 는 그 describe
 * 안에 갇혀 서로 안 보인다. 파일 전체에 걸리는 것만 여기 둔다:
 *  - `jest.mock` 두 개(storage·expo-router)는 파일 전체에 걸린다 — 라우터 목은 옛 8개 중 가장 넓은 모양.
 *  - msw listen/close 와 모듈 싱글턴 리셋(토큰·연타 창)은 최상위 훅이 한다 — describe 안에서만 비우면
 *    앞 describe 가 켠 토큰이 뒤 describe 로 새어 "게스트" 전제가 깨진다.
 *  - 옛 `.integration`·`.states` 의 라우터 목에는 `router` 가 없었다. 그 두 관점은 라우터를 부르면 TypeError 로
 *    red 였는데, 합친 목은 router 를 주므로 그 성질을 `expectNoRouterCall` 부재 단언으로 옮겼다.
 */

// authedClient(생성 클라이언트가 타는 mutator의 인증 계층)가 @/shared/storage를 정적으로
// 물고 있다 — expo-secure-store 실물 로드를 피하려면 목킹해야 한다. 게스트 여부는 메모리 토큰
// (`getAccessToken`)이 정하므로 저장소 값은 동작에 닿지 않는다(옛 `.fab` 의 null 값 목을 통일, 01b Q3).
jest.mock('@/shared/storage', () => ({
  saveTokens: jest.fn().mockResolvedValue(undefined),
  getTokens: jest.fn().mockResolvedValue({
    accessToken: 'old-access',
    refreshToken: 'old-refresh',
  }),
  clearTokens: jest.fn().mockResolvedValue(undefined),
  hasStoredToken: jest.fn().mockResolvedValue(true),
}));

// jest.mock 팩토리는 파일 맨 위로 끌어올려진다 — 팩토리가 참조하는 바깥 변수는 이름이 `mock`으로
// 시작해야 호이스팅 예외를 받는다. 라우터 메서드는 화살표로 감싸 **불릴 때** 목을 읽는다(지연 참조).
let mockSearchParams: {
  region?: string;
  // TRIP-1273 — 지역 피커가 함께 싣는 코드·시도(★9). 리셋은 파일 최상위 beforeEach 가 `{}` 로 한다.
  regionCode?: string;
  sido?: string;
  amenity?: string | string[];
  stayType?: string | string[];
} = {};
const {
  push: mockPush,
  replace: mockReplace,
  dismissTo: mockDismissTo,
  back: mockBack,
  setParams: mockSetParams,
} = routerSpies;

jest.mock('expo-router', () =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('@/test-support/expoRouterMock').createExpoRouterMock({
    router: ['push', 'replace', 'back', 'dismissTo', 'setParams', 'canGoBack'],
    params: () => ({ ...mockSearchParams }),
  })
);

// TRIP-1581 — 인기 숙소·전체 보기는 제휴 시트를 거쳐 브라우저로 연다(실제 열기는 목).
jest.mock('expo-linking', () => ({
  openURL: jest.fn().mockResolvedValue(true),
  canOpenURL: jest.fn().mockResolvedValue(true),
}));

/** 옛 `.integration`·`.states` 의 목은 router 가 없어 어떤 항법이든 TypeError 였다 — 그 그물을 단언으로 옮긴다. */
function expectNoRouterCall(): void {
  expect(mockPush).not.toHaveBeenCalled();
  expect(mockReplace).not.toHaveBeenCalled();
  expect(mockDismissTo).not.toHaveBeenCalled();
  expect(mockBack).not.toHaveBeenCalled();
  expect(mockSetParams).not.toHaveBeenCalled();
}

beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
beforeEach(() => {
  mockSearchParams = {};
  mockPush.mockClear();
  mockReplace.mockClear();
  mockDismissTo.mockClear();
  mockBack.mockClear();
  mockSetParams.mockClear();
  // 모듈 싱글턴 — 연타 가드 창·메모리 토큰은 앱 전체에 하나라 describe 사이로 샌다.
  resetPressGuard();
  clearAccessToken();
});
afterEach(() => {
  server.resetHandlers();
  clearAccessToken();
});
// TRIP-1754 — 토스트 슬롯은 모듈 싱글턴이라 앞 테스트의 토스트가 샌다. 파일 최상위에서 비운다(describe 안이면 샌다).
afterEach(resetToast);
afterAll(() => server.close());

// 옛 StaySearchPage.integration (AC-8)
describe('요청 URL — region 과 부산 폴백 (옛 본 파일)', () => {
  afterEach(expectNoRouterCall);

  /**
   * AC-8 — `StaySearchPage` 배선: `useLocalSearchParams`의 `region`(없으면 `'부산'` 폴백)으로
   * `useStaySearch({ region })`을 호출하고, 그 region이 실제 요청 URL에 실린다.
   *
   * 왜 통합 버킷인가: axios는 params 객체를 어댑터 **안에서** 직렬화하므로, 커스텀 어댑터가
   * 받는 시점엔 아직 객체다 — 직렬화가 끝난 최종 URL은 msw만 관찰할 수 있다
   * (`useStaySearch.integration.test.tsx:20-22` 계승).
   */

  /** authWiring.integration.test.ts:59와 같은 값(리포 관례). */

  /** msw가 돌려줄 1건 응답 — 화면까지 실제로 데이터가 흘렀는지 이름으로 확인한다. */
  const FIXTURE = {
    items: [
      {
        externalSource: 'NAVER',
        externalId: 'jeju-1',
        name: '테스트 스테이',
        lat: 33.45,
        lng: 126.57,
        region: 'jeju',
        amenities: ['ocean'],
        stayType: 'HOTEL',
        price: { amount: 50000, currency: 'KRW' },
      },
    ],
    degraded: false,
    filterZeroReasons: [],
  };

  /** 나가는 요청의 최종 URL 전부(직렬화가 끝난 뒤 값 — msw만 이걸 관찰할 수 있다). */
  let observedUrls: string[] = [];

  function onRequestStart({ request }: { request: Request }): void {
    observedUrls.push(request.url);
  }

  beforeAll(() => {
    server.events.on('request:start', onRequestStart);
  });
  afterAll(() => {
    server.events.removeListener('request:start', onRequestStart);
  });

  beforeEach(() => {
    observedUrls = [];
    mockSearchParams = {};
    // 기본 handlers.ts에 stays 핸들러가 0건이므로 매 테스트마다 건다 — afterEach의
    // resetHandlers()가 이전 테스트의 오버라이드를 지우므로 beforeEach에서 다시 건다
    // (useStaySearch.integration.test.tsx:88 사유 동일).
    server.use(
      http.get(`${BASE}/stays/search`, () => HttpResponse.json(FIXTURE))
    );
  });

  /** useBootstrapGate.test.tsx:53 · useStaySearch.integration.test.tsx:139의 것과 동형. */
  describe('StaySearchPage — region이 요청 URL에 그대로 실린다 (AC-8)', () => {
    it('쿼리 파라미터의 region이 /stays/search 요청 URL에 실리고 응답이 화면까지 흐른다', async () => {
      // 준비 — ASCII 값을 쓴다(한글은 퍼센트 인코딩되어 실패 메시지를 읽을 수 없다,
      // useStaySearch.integration.test.tsx:106 관례).
      mockSearchParams = { region: 'jeju' };

      // 실행
      render(<StaySearchPage />, { wrapper: createGcZeroWrapper() });
      await waitFor(() =>
        expect(screen.getByText('테스트 스테이')).toBeOnTheScreen()
      );

      // 단언 — 호출이 정확히 1건 없으면 아래 URL 단언이 "요청이 아예 안 나가서" 공허해진다.
      const hits = observedUrls.filter(
        (raw) => new URL(raw).pathname === '/api/v1/stays/search'
      );
      expect(hits).toHaveLength(1);
      expect(new URL(hits[0]).searchParams.get('region')).toBe('jeju');
    });
  });

  describe('StaySearchPage — region이 없으면 부산으로 떨어진다 (AC-8 폴백)', () => {
    it('useLocalSearchParams가 빈 객체를 주면 region=부산으로 요청이 나간다', async () => {
      mockSearchParams = {};

      render(<StaySearchPage />, { wrapper: createGcZeroWrapper() });

      // useQuery는 첫 렌더에 data가 undefined다 — 페이지가 data.items로 접근하면 여기서
      // TypeError로 죽는다. `data?.items ?? []` 방어의 유일한 심판이 이 렌더다(Seed §3).
      // 빈 결과 화면 자체(헤더 '부산 · 0곳')는 TRIP-182 범위라 여기서 보지 않는다.
      await waitFor(() => expect(observedUrls.length).toBeGreaterThan(0));

      const hits = observedUrls.filter(
        (raw) => new URL(raw).pathname === '/api/v1/stays/search'
      );
      expect(hits).toHaveLength(1);
      // URL.searchParams.get()이 퍼센트 인코딩을 자동으로 되돌리므로 한글 비교가 성립한다.
      // '부산'은 폴백 계약값 자체라 ASCII로 바꿀 수 없다.
      expect(new URL(hits[0]).searchParams.get('region')).toBe('부산');
    });
  });
});

// 옛 StaySearchPage.cardNav — TRIP-457 AC-5·AC-7, TRIP-1013
describe('카드 → 상세 push (옛 .cardNav)', () => {
  /**
   * TRIP-457 AC-5(배선) — e02 카드 탭이 실제로 상세 라우트 push 로 이어진다는 증거.
   * 화면은 `onPressCard?(item)` 콜백만 올린다(cardPress.test) — 그 콜백이 진짜 `/stays/[stayId]`
   * push(객체형)로 이어지는지는 이 배선 층에서만 확인된다.
   *
   * *(개념·★F-3)* push 는 리포 idiom 인 **객체형**: `router.push({ pathname:'/stays/[stayId]',
   * params:{ stayId } })`(CoPick·MustVisit 선례). `stayId` 는 raw `stayKey`(콜론 포함) —
   * expo-router 가 세그먼트를 자동 인코딩하고 수신측이 자동 디코딩하므로 수동 encodeURIComponent 를
   * 걸지 않는다(이중 인코딩 회피). TRIP-940 부터 load-bearing 은 `stayId` 하나다 — 상세가 그 값으로
   * `GET /stays/{stayId}` 를 부른다(구 `item` JSON param 폐기, 01b D0).
   */

  const ITEM_A: StayItem = {
    externalSource: 'NAVER',
    externalId: 's1',
    name: '해운대 그랜드 호텔',
    lat: 35.1587,
    lng: 129.1604,
    region: '해운대',
    amenities: ['ocean'],
    stayType: 'HOTEL',
    price: { amount: 145000, currency: 'KRW' },
  };
  const KEY_A = `${ITEM_A.externalSource}:${ITEM_A.externalId}`;

  const SEARCH_RESPONSE = {
    items: [ITEM_A],
    degraded: false,
    filterZeroReasons: [],
  };

  beforeEach(() => {
    resetPressGuard(); // TRIP-1013 — 연타 가드 창(모듈 전역)이 앞 테스트에서 새지 않게 닫는다.
    mockSearchParams = { region: '해운대' };
    mockPush.mockClear();
    server.use(
      http.get(`${BASE}/stays/search`, () =>
        HttpResponse.json(SEARCH_RESPONSE)
      ),
      http.get(`${BASE}/saved-stays`, () => HttpResponse.json([]))
    );
  });

  /** push 호출 인자 중 상세 라우트로 가는 객체형 push 만 골라낸다. */
  function detailPushes() {
    return mockPush.mock.calls
      .map((call) => call[0])
      .filter(
        (arg): arg is { pathname: string; params: Record<string, unknown> } =>
          typeof arg === 'object' &&
          arg !== null &&
          (arg as { pathname?: string }).pathname === '/stays/[stayId]'
      );
  }

  describe('N1 · 카드 press → 상세 push (AC-5)', () => {
    // TRIP-940 AC-10 재작성 — 상세가 `GET /stays/{stayId}` 로 스스로 조회하므로 item(JSON) 을 싣지
    // 않는다(01b D0). toHaveBeenCalledWith 는 toEqual 과 같은 재귀 비교라 params 에 item 이 남으면 red.
    it('카드를 누르면 stayKey·출처(src=search)만 실어 /stays/[stayId] 로 push 한다(item 없음)', async () => {
      render(<StaySearchPage />, { wrapper: createGcZeroWrapper() });
      await waitFor(() =>
        expect(screen.getByText(ITEM_A.name)).toBeOnTheScreen()
      );

      fireEvent.press(screen.getByTestId(`stay-card-${KEY_A}`));

      expect(mockPush).toHaveBeenCalledWith({
        pathname: '/stays/[stayId]',
        params: { stayId: KEY_A, src: 'search' },
      });
    });
  });

  describe('N2 · 하트 press 는 상세 push 를 삼키지 않는다 (AC-7 배선)', () => {
    it('게스트 하트 press 는 상세 라우트 push 를 0건으로 둔다', async () => {
      // "아직 없다" 앵커 — 게스트 전제. 토큰은 모듈 싱글턴이라 앞 describe 가 켜 두면 새는데, 지금 이 앞에는 토큰을 켜는 관점이 없다
      // (저장 하트는 파일 뒤쪽이다 — 리셋은 최상위 afterEach 의 clearAccessToken 이 맡는다). 순서가 바뀌어도 게스트 전제를 지킨다.
      expect(getAccessToken()).toBeNull();
      render(<StaySearchPage />, { wrapper: createGcZeroWrapper() });
      await waitFor(() =>
        expect(
          screen.getByTestId(`stay-card-save-${KEY_A}-outline`)
        ).toBeOnTheScreen()
      );

      fireEvent.press(screen.getByTestId(`stay-card-save-${KEY_A}`));

      // 상세 라우트로 가는 push 는 없다(로그인 유도 push 는 별개 문자열 인자라 제외된다).
      expect(detailPushes()).toHaveLength(0);
    });
  });
});

// 옛 StaySearchPage.emptyCta — TRIP-416·TRIP-499
describe('빈 결과 CTA 배선 (옛 .emptyCta)', () => {
  /**
   * TRIP-416 AC-1·2·4·5(배선) — e02 빈 상태 카드 CTA 4종이 실제로 라우터를 부른다는 증거.
   * 화면은 라우터·params 를 모르므로(FSD 경계), 카드 버튼 press 가 진짜로 `/explore/region` 진입·
   * 필터 URL 갱신으로 이어지는지는 이 배선 층에서만 확인할 수 있다.
   *
   * 무엇을 보장하나:
   *  - empty "지역 바꾸기" press → `router.push('/explore/region?purpose=stay')`(상단 지역 칩과
   *    같은 목적지, TRIP-499 재배선 — 여행지 선택 정본).
   *  - empty "필터 완화"(적용필터 있음) press → `router.setParams({amenity:[], stayType:[]})`.
   *  - filter-zero "필터 초기화" press → 전체 해제(위와 동일 동작).
   *  - filter-zero "'{원인}' 필터 해제" press → 원인만 뺀 값으로 `setParams`(조식은 남고 오션뷰만 빠짐).
   *  - 나간 params 가 재조회 URL 에 실리는 것은 기존 AC-8/12(.states.integration.test.tsx)가 담보.
   *
   * 인프라(msw·mock·wrapper)는 `StaySearchPage.filter.integration.test.tsx`를 그대로 복제한다
   * (공용화하지 않는 것이 리포 관례). `StaySearchPage.tsx`는 `import { router } from 'expo-router'`
   * 정적 싱글턴을 쓰므로 목이 `router` 객체를 제공해야 한다(useRouter 훅 아님).
   */

  /** 0건 + 필터 사유 없음 → empty 상태로 접힌다. */
  const EMPTY_RESPONSE = { items: [], degraded: false, filterZeroReasons: [] };
  /** 0건 + 필터 사유 있음 → filter-zero 상태로 접힌다. */
  const FILTER_ZERO_RESPONSE = {
    items: [],
    degraded: false,
    filterZeroReasons: ['amenity:오션뷰'],
  };

  beforeEach(() => {
    mockSearchParams = { region: 'jeju' };
    mockPush.mockClear();
    mockSetParams.mockClear();
    // handlers.ts 에 /stays/search 핸들러가 없다 — it 안에서 상태별 응답을 덮어쓴다.
    server.use(
      http.get(`${BASE}/stays/search`, () => HttpResponse.json(EMPTY_RESPONSE))
    );
  });

  describe('StaySearchPage — empty 지역 바꾸기 (TRIP-499 · AC-4)', () => {
    it('지역 바꾸기 버튼을 누르면 여행지 선택 /explore/region?purpose=stay 로 push 한다', async () => {
      // 준비: 필터 없는 빈 상태.
      render(<StaySearchPage />, { wrapper: createGcZeroWrapper() });
      await waitFor(() =>
        expect(screen.getByTestId('stay-search-empty')).toBeOnTheScreen()
      );

      // 실행
      fireEvent.press(screen.getByTestId('stay-search-empty-region'));

      // 단언 — 상단 지역 칩과 같은 목적지. 철자는 공유 헬퍼 출력으로 잠근다(TRIP-989 F 철자 사슬).
      expect(mockPush).toHaveBeenCalledWith(regionPickerHref('stay'));
    });
  });

  describe('StaySearchPage — empty 필터 완화 (AC-2)', () => {
    it('적용필터가 있을 때 필터 완화 버튼을 누르면 전체 해제로 setParams 한다', async () => {
      // 준비: amenity 가 걸린 빈 상태(→ activeFilterCount 1, 버튼 노출).
      mockSearchParams = { region: 'jeju', amenity: '조식' };
      render(<StaySearchPage />, { wrapper: createGcZeroWrapper() });
      await waitFor(() =>
        expect(screen.getByTestId('stay-search-empty')).toBeOnTheScreen()
      );

      // 실행
      fireEvent.press(screen.getByTestId('stay-search-empty-filter'));

      // 단언: amenity/stayType 두 키만 비운다(region 은 merge 로 유지 — 넣지 않는다).
      expect(mockSetParams).toHaveBeenCalledWith({ amenity: [], stayType: [] });
    });
  });

  describe('StaySearchPage — filter-zero 필터 초기화 (AC-4)', () => {
    it('필터 초기화 버튼을 누르면 전체 해제로 setParams 한다', async () => {
      // 준비: 원인이 있는 filter-zero 상태.
      mockSearchParams = { region: 'jeju', amenity: '오션뷰' };
      server.use(
        http.get(`${BASE}/stays/search`, () =>
          HttpResponse.json(FILTER_ZERO_RESPONSE)
        )
      );
      render(<StaySearchPage />, { wrapper: createGcZeroWrapper() });
      await waitFor(() =>
        expect(screen.getByTestId('stay-search-filterzero')).toBeOnTheScreen()
      );

      // 실행
      fireEvent.press(screen.getByTestId('stay-search-filterzero-reset'));

      // 단언
      expect(mockSetParams).toHaveBeenCalledWith({ amenity: [], stayType: [] });
    });
  });

  describe('StaySearchPage — filter-zero 원인 필터만 해제 (AC-5)', () => {
    it('원인 필터 해제 버튼을 누르면 원인(오션뷰)만 빠지고 나머지(조식)는 남는다', async () => {
      // 준비: 원인(오션뷰)과 무관한 조식이 함께 걸린 filter-zero 상태.
      mockSearchParams = { region: 'jeju', amenity: ['오션뷰', '조식'] };
      server.use(
        http.get(`${BASE}/stays/search`, () =>
          HttpResponse.json(FILTER_ZERO_RESPONSE)
        )
      );
      render(<StaySearchPage />, { wrapper: createGcZeroWrapper() });
      await waitFor(() =>
        expect(screen.getByTestId('stay-search-filterzero')).toBeOnTheScreen()
      );

      // 실행
      fireEvent.press(screen.getByTestId('stay-search-filterzero-clear'));

      // 단언: filterZeroReasons[0]='amenity:오션뷰' → amenity 에서 오션뷰만 제거, 조식 유지.
      expect(mockSetParams).toHaveBeenCalledWith({
        amenity: ['조식'],
        stayType: [],
      });
    });
  });
});

// 옛 StaySearchPage.fab — TRIP-725
describe('2단 FAB 목적지 (옛 .fab)', () => {
  /**
   * TRIP-725 AC-8 (배선) — e02 우하단 2단 원형 FAB 이 실제로 목적지 라우트로 push 되는 증거.
   * 화면은 라우터를 모르므로(FSD 경계), FAB press 가 흰 하트→`/stays/saved`·＋→`/stays/register`로
   * 이어지는지는 이 배선 층(페이지)에서만 확인할 수 있다(현재 e02 FAB 목적지 통합 심판이 0 —
   * traps-stay). 알약 "여행 만들기"→`/trips/new/step1` 배선은 폐기된다.
   *
   * 인프라: `StaySearchPage.save.integration.test.tsx` 의 expo-router 목(mockPush)·MSW·
   * QueryClientProvider 래퍼를 복제한다(공용화 안 함 — 리포 관례). FAB press 는 인증과 무관하므로
   * 게스트(토큰 미설정)로 돌린다(담은 목록 GET 은 안 나간다).
   */

  const ITEM: StayItem = {
    externalSource: 'NAVER',
    externalId: 's1',
    name: '해운대 그랜드 호텔',
    lat: 35.1587,
    lng: 129.1604,
    region: '해운대',
    amenities: ['ocean'],
    stayType: 'HOTEL',
    price: { amount: 120000, currency: 'KRW' },
  };

  const SEARCH_RESPONSE = {
    items: [ITEM],
    degraded: false,
    filterZeroReasons: [],
  };

  beforeEach(() => {
    mockSearchParams = { region: '부산' };
    mockPush.mockClear();
    clearAccessToken();
    server.use(
      http.get(`${BASE}/stays/search`, () =>
        HttpResponse.json(SEARCH_RESPONSE)
      ),
      // 게스트라 담은 목록 조회는 안 나가지만, onUnhandledRequest:'error' 방어로 등록해 둔다.
      http.get(`${BASE}/saved-stays`, () => HttpResponse.json([]))
    );
  });

  describe('AC-8 · e02 2단 FAB 목적지 배선 (TRIP-725)', () => {
    it('흰 하트 FAB press → router.push("/stays/saved")', async () => {
      render(<StaySearchPage />, { wrapper: createGcZeroWrapper() });

      // FAB 은 데이터와 무관한 absolute 오버레이라 즉시 뜬다.
      const saved = await screen.findByTestId('stay-search-fab-saved');
      fireEvent.press(saved);

      await waitFor(() =>
        expect(mockPush).toHaveBeenCalledWith('/stays/saved')
      );
    });

    it('분홍 ＋ FAB press → router.push("/stays/register")', async () => {
      render(<StaySearchPage />, { wrapper: createGcZeroWrapper() });

      const register = await screen.findByTestId('stay-search-fab-register');
      fireEvent.press(register);

      await waitFor(() =>
        expect(mockPush).toHaveBeenCalledWith('/stays/register')
      );
    });
  });

  // TRIP-1553 — 숙소 검색의 ✦ 도우미 FAB(TRIP-1321)는 헤더로 옮기지 않고 없앴다(사용자 결정 2026-10-22).
  // 목록 끝 여백이 2단 FAB 윗변으로 돌아오는 것·토스트 바닥은 className 이라 6-b 실기 몫이다.
  describe('✦ 도우미 FAB 는 없다 (TRIP-1553)', () => {
    it('2단 FAB 는 뜨는데 ✦ 는 없다', async () => {
      render(<StaySearchPage />, { wrapper: createGcZeroWrapper() });

      // 짝 앵커 — FAB 층이 그려진 뒤에도 ✦ 만 없음을 보인다.
      expect(await screen.findByTestId('stay-search-fab-saved')).toBeTruthy();
      expect(screen.getByTestId('stay-search-fab-register')).toBeTruthy();
      expect(screen.queryByTestId('assistant-fab')).toBeNull();
    });
  });
});

// 옛 StaySearchPage.filter — TRIP-415·TRIP-499
describe('지역 칩·필터 시트 (옛 .filter)', () => {
  /**
   * TRIP-415 — 지역·필터 칩 배선(page 몫). 화면은 라우터·시트를 모르므로, 칩 press 가 실제로
   * 라우팅·시트 열기·필터 적용으로 이어지는지는 이 배선 층에서만 확인할 수 있다.
   *
   * 무엇을 보장하나:
   *  - 지역 칩 press → `/explore/region?purpose=stay` 진입(여행지 선택 정본, TRIP-499 재배선 —
   *    통합검색 대신 지역 선택 화면 재사용).
   *  - 필터 칩 press → 시트 열림(`stay-filter-sheet`), 옵션 토글 → [적용] → 고른 조건이
   *    `router.setParams`로 나간다(그 params 가 재조회 URL 에 실리는 것은 기존 AC-8/12 가 담보).
   *
   * 인프라(msw·mock·wrapper)는 기존 `StaySearchPage.integration.test.tsx`와 동형.
   */

  const FIXTURE = {
    items: [
      {
        externalSource: 'NAVER',
        externalId: 'jeju-1',
        name: '테스트 스테이',
        lat: 33.45,
        lng: 126.57,
        region: 'jeju',
        amenities: ['ocean'],
        stayType: 'HOTEL',
        price: { amount: 50000, currency: 'KRW' },
      },
    ],
    degraded: false,
    filterZeroReasons: [],
  };

  beforeEach(() => {
    mockSearchParams = { region: 'jeju' };
    mockPush.mockClear();
    mockSetParams.mockClear();
    server.use(
      http.get(`${BASE}/stays/search`, () => HttpResponse.json(FIXTURE))
    );
  });

  describe('StaySearchPage — 지역 칩 (TRIP-499 · AC-3)', () => {
    it('지역 칩을 누르면 여행지 선택 /explore/region?purpose=stay 로 간다', async () => {
      render(<StaySearchPage />, { wrapper: createGcZeroWrapper() });
      await waitFor(() =>
        expect(screen.getByText('테스트 스테이')).toBeOnTheScreen()
      );

      fireEvent.press(screen.getByTestId('stay-search-filter-region'));

      // 철자는 공유 헬퍼 출력으로 잠근다(TRIP-989 F — 985 철자 사슬의 stay 고리). 완전 일치라 stay↔trip 오타도 잡는다.
      expect(mockPush).toHaveBeenCalledWith(regionPickerHref('stay'));
    });
  });

  describe('StaySearchPage — 필터 시트 (TRIP-415)', () => {
    it('필터 칩 → 시트 열림 → 옵션 토글 → 적용 시 그 조건이 setParams 로 나간다', async () => {
      render(<StaySearchPage />, { wrapper: createGcZeroWrapper() });
      await waitFor(() =>
        expect(screen.getByText('테스트 스테이')).toBeOnTheScreen()
      );

      // 필터 칩 → 시트 열림(gorhom 목이 children 을 무조건 렌더하므로, 시트 컴포넌트가
      // 마운트됐는지=페이지가 열었는지로 관찰한다).
      fireEvent.press(screen.getByTestId('stay-search-filter-more'));
      expect(screen.getByTestId('stay-filter-sheet')).toBeOnTheScreen();

      // 결과 facet 두 축(편의시설 ocean·숙소유형 HOTEL)을 골라 적용 → 두 축 모두 setParams 로
      // 나간다. amenity 만 보면 stayType 배선을 지우거나 오배선해도 통과한다(code-critic W-1).
      fireEvent.press(screen.getByTestId('stay-filter-amenity-ocean'));
      fireEvent.press(screen.getByTestId('stay-filter-staytype-HOTEL'));
      fireEvent.press(screen.getByTestId('stay-filter-apply'));

      expect(mockSetParams).toHaveBeenCalledTimes(1);
      expect(mockSetParams.mock.calls[0][0]).toEqual(
        expect.objectContaining({ amenity: ['ocean'], stayType: ['HOTEL'] })
      );

      // 적용하면 시트가 닫힌다(setSheetOpen(false) — 안 닫으면 이 단언이 red, code-critic N-1).
      expect(screen.queryByTestId('stay-filter-sheet')).toBeNull();
    });

    it('URL 에 이미 필터가 걸려 있으면 "필터" 칩 배지가 적용값 개수를 보인다', async () => {
      // 이미 amenity=ocean 이 적용된 상태로 진입 — 배지는 초안(마운트 시 [])이 아니라
      // 적용값(params)에서 나와야 "1"이다(code-critic W-2 — 초안에서 뽑으면 0으로 거짓말).
      mockSearchParams = { region: 'jeju', amenity: 'ocean' };

      render(<StaySearchPage />, { wrapper: createGcZeroWrapper() });
      await waitFor(() =>
        expect(screen.getByText('테스트 스테이')).toBeOnTheScreen()
      );

      expect(screen.getByTestId('stay-search-filter-more')).toHaveTextContent(
        /1/
      );
    });
  });
});

// 옛 StaySearchPage.priceFilter — TRIP-457·TRIP-1019·TRIP-989
describe('가격대 필터 (옛 .priceFilter)', () => {
  /**
   * TRIP-457 AC-12·AC-13 — e02 가격대 칩 "복구"(01b Q4 (a) 클라이언트 가격대 필터).
   *
   * 무엇을 보장하나: 현재 `handlePressFilter` 에 `axis==='price'` 분기가 **아예 없어** 가격대 칩이
   * 무동작이다(이 티켓이 고치는 결함). 복구 후 가격대 칩 → 가격대 시트 열림 → 버킷 선택 → 페이지가
   * `priceRangeFilter` 로 `items` 를 파생 필터해 화면 목록이 좁혀진다. 지역 칩·필터 시트 기존 배선은
   * 무회귀(AC-13).
   *
   * *(개념·★F-11)* gorhom 목이 통과 컴포넌트라 실제 시트 열림은 무심판 — "페이지가 시트를
   * 마운트했나(testID present)"·"목록이 실제로 좁혀졌나"만 잰다. 실 슬라이드/딤은 6-b 실기.
   */

  const CHEAP: StayItem = {
    externalSource: 'NAVER',
    externalId: 'cheap',
    name: '게스트하우스 알뜰',
    lat: 35.1,
    lng: 129.1,
    region: '부산',
    amenities: [],
    stayType: 'GUESTHOUSE',
    price: { amount: 50000, currency: 'KRW' },
  };
  const LUX: StayItem = {
    externalSource: 'NAVER',
    externalId: 'lux',
    name: '오션 스위트',
    lat: 35.2,
    lng: 129.2,
    region: '부산',
    amenities: ['ocean'],
    stayType: 'HOTEL',
    price: { amount: 250000, currency: 'KRW' },
  };
  const KEY_CHEAP = `${CHEAP.externalSource}:${CHEAP.externalId}`;
  const KEY_LUX = `${LUX.externalSource}:${LUX.externalId}`;

  const SEARCH_RESPONSE = {
    items: [CHEAP, LUX],
    degraded: false,
    filterZeroReasons: [],
  };

  beforeEach(() => {
    mockSearchParams = { region: '부산' };
    mockPush.mockClear();
    server.use(
      http.get(`${BASE}/stays/search`, () =>
        HttpResponse.json(SEARCH_RESPONSE)
      ),
      http.get(`${BASE}/saved-stays`, () => HttpResponse.json([]))
    );
  });

  describe('PF1·PF2 · 가격대 칩 복구 (AC-12)', () => {
    it('가격대 칩 → 시트 열림 → over-200k 선택 → 저가 카드가 사라진다', async () => {
      render(<StaySearchPage />, { wrapper: createGcZeroWrapper() });
      await waitFor(() => {
        expect(screen.getByTestId(`stay-card-${KEY_CHEAP}`)).toBeOnTheScreen();
        expect(screen.getByTestId(`stay-card-${KEY_LUX}`)).toBeOnTheScreen();
      });

      // 무동작 아님 — 가격대 시트가 열린다(이 티켓이 고치는 결함).
      fireEvent.press(screen.getByTestId('stay-search-filter-price'));
      expect(screen.getByTestId('stay-price-sheet')).toBeOnTheScreen();

      // over-200k 선택 → 목록이 파생 필터된다(50k 게스트하우스가 빠지고 250k 만 남는다).
      fireEvent.press(screen.getByTestId('stay-price-option-over-200k'));

      expect(screen.getByTestId(`stay-card-${KEY_LUX}`)).toBeOnTheScreen();
      expect(screen.queryByTestId(`stay-card-${KEY_CHEAP}`)).toBeNull();
    });
  });

  // ── TRIP-989 E · Q4 ─────────────────────────────────────────────────────────────────────
  // 가격대는 서버 파라미터가 없어 클라이언트에서만 거른다(BR-U1-15, priceRangeFilter). 그래서 가격 때문에
  // 0곳이 되면 서버 filterZeroReasons 가 비어 **empty** 얼굴이 된다 — 사용자가 보는 탈출구는 "필터 완화"다
  // (02a ★4). 표본 버킷은 5만·25만 두 장을 다 빼는 100k-200k 다(★5).

  /** 0건 + 필터 사유 있음 → filter-zero(가격이 아니라 amenity 가 원인). */
  const FILTER_ZERO_RESPONSE = {
    items: [],
    degraded: false,
    filterZeroReasons: ['amenity:오션뷰'],
  };

  function priceChip() {
    return screen.getByTestId('stay-search-filter-price');
  }

  function bucketLabel(id: PriceBucketId): string {
    const label = PRICE_BUCKETS.find((bucket) => bucket.id === id)?.label;
    if (!label) throw new Error(`PRICE_BUCKETS 에 ${id} 가 없다`);
    return label;
  }

  /** 가격대 칩 → 시트 → 버킷 선택. 고르는 순간 시트가 닫힌다(TRIP-1019 Q1) — 칩 라벨은 `within(priceChip())`
   * 로만 읽는다(시트가 열려 있던 시절엔 같은 라벨이 두 곳에 떴다, ★6). */
  function applyPrice(id: PriceBucketId): void {
    fireEvent.press(priceChip());
    fireEvent.press(screen.getByTestId(`stay-price-option-${id}`));
  }

  /** 가격대 칩이 "안 걸린" 얼굴인가 — 선택 아님 + 라벨 "가격대". */
  function expectPriceCleared(): void {
    expect(priceChip()).not.toBeSelected();
    expect(within(priceChip()).getByText('가격대')).toBeOnTheScreen();
  }

  // TRIP-1019 #013(결정 3) — "필터 N" 배지는 **필터 시트에서 고른 것**(편의시설·숙소 유형)만 센다. 가격대는
  // 자기 칩이 이미 버킷 이름·선택 얼굴로 드러나므로 배지에서 뺀다(TRIP-989 Q1 "가격도 1로 센다"를 뒤집는다).
  // ★ 짝(필수): 배지에서 가격을 빼도 empty 카드 "필터 완화"는 가격이 걸려 있으면 **켜져 있어야** 한다 —
  // 같은 숫자 하나로 두 일을 하던 자리라(브리프 맹점 ③), 배지 숫자만 줄이면 가격 때문에 0곳이 된 사용자가
  // 갇힌다(INV-4, E-3). 구 E-2("배지 1")를 지우지 않고 새 계약으로 옮겼다.
  describe('E-2 · 가격대는 "필터" 배지에 세지 않되, 0곳의 "필터 완화"는 켠다 (TRIP-1019 #013 · BR-U1-16 · INV-4)', () => {
    it('가격대만 걸면 "필터" 배지에 숫자가 없고, 0곳 카드의 "필터 완화"는 켜져 있다', async () => {
      render(<StaySearchPage />, { wrapper: createGcZeroWrapper() });
      await waitFor(() =>
        expect(screen.getByTestId(`stay-card-${KEY_LUX}`)).toBeOnTheScreen()
      );
      // 준비 확인: 아무 필터도 없으면 배지 숫자가 없다.
      expect(
        screen.getByTestId('stay-search-filter-more')
      ).not.toHaveTextContent(/\d/);

      applyPrice('100k-200k');

      // 앵커: 가격이 실제로 걸려 0곳이 됐다(가격이 안 걸려서 배지가 비는 공허 통과 방지).
      expect(screen.getByTestId('stay-search-empty')).toBeOnTheScreen();
      expect(priceChip()).toBeSelected();
      expect(
        within(priceChip()).getByText(bucketLabel('100k-200k'))
      ).toBeOnTheScreen();
      // 금지: 배지에 가격이 세지지 않는다.
      expect(
        screen.getByTestId('stay-search-filter-more')
      ).not.toHaveTextContent(/\d/);
      // 짝: 탈출구는 켜져 있다.
      expect(screen.getByTestId('stay-search-empty-filter')).not.toBeDisabled();
    });

    it('편의시설 1개 + 가격대를 걸면 배지는 1이다(가격은 세지 않는다)', async () => {
      mockSearchParams = { region: '부산', amenity: '오션뷰' };
      render(<StaySearchPage />, { wrapper: createGcZeroWrapper() });
      await waitFor(() =>
        expect(screen.getByTestId(`stay-card-${KEY_LUX}`)).toBeOnTheScreen()
      );
      // 준비 확인: 편의시설 하나만 걸린 배지는 1이다.
      expect(screen.getByTestId('stay-search-filter-more')).toHaveTextContent(
        /1/
      );

      applyPrice('over-200k');

      // 앵커: 가격이 걸려 25만 카드만 남았다.
      expect(priceChip()).toBeSelected();
      expect(screen.queryByTestId(`stay-card-${KEY_CHEAP}`)).toBeNull();
      // 배지는 여전히 1 — 2 가 아니다.
      expect(screen.getByTestId('stay-search-filter-more')).toHaveTextContent(
        /1/
      );
      expect(
        screen.getByTestId('stay-search-filter-more')
      ).not.toHaveTextContent(/2/);
    });
  });

  // TRIP-1019 #013 · 01b Q1 — "적용" 버튼이 없어졌으니 옵션을 고르는 것이 곧 끝이다. 고르면 적용과 함께 시트가
  // 닫힌다. gorhom 목은 통과형이라 "시트가 화면에서 내려갔는가"는 못 본다 — 페이지가 시트를 **내렸는가**
  // (마운트 해제)까지만 잰다. 실제 슬라이드 닫힘은 6-b.
  describe('PF-close · 옵션을 고르면 적용과 함께 시트가 닫힌다 (TRIP-1019 #013 · 01b Q1)', () => {
    it('over-200k 를 누르면 목록이 좁혀지고, 가격대 시트가 사라진다', async () => {
      render(<StaySearchPage />, { wrapper: createGcZeroWrapper() });
      await waitFor(() =>
        expect(screen.getByTestId(`stay-card-${KEY_LUX}`)).toBeOnTheScreen()
      );
      fireEvent.press(priceChip());
      // 앵커: 시트가 열렸다(처음부터 없어서 통과하는 부재 단언 방지).
      expect(screen.getByTestId('stay-price-sheet')).toBeOnTheScreen();

      fireEvent.press(screen.getByTestId('stay-price-option-over-200k'));

      // 적용됐다.
      expect(screen.queryByTestId(`stay-card-${KEY_CHEAP}`)).toBeNull();
      expect(priceChip()).toBeSelected();
      // 닫혔다.
      expect(screen.queryByTestId('stay-price-sheet')).toBeNull();
    });
  });

  describe('E-3 · 가격 때문에 0곳 → "필터 완화"로 빠져나온다 (TRIP-989 · 01b E · INV-4)', () => {
    it('empty "필터 완화"를 누르면 가격대가 풀리고 두 카드가 다시 보인다', async () => {
      render(<StaySearchPage />, { wrapper: createGcZeroWrapper() });
      await waitFor(() =>
        expect(screen.getByTestId(`stay-card-${KEY_LUX}`)).toBeOnTheScreen()
      );
      applyPrice('100k-200k');
      expect(screen.getByTestId('stay-search-empty')).toBeOnTheScreen();

      fireEvent.press(screen.getByTestId('stay-search-empty-filter'));

      expect(screen.getByTestId(`stay-card-${KEY_CHEAP}`)).toBeOnTheScreen();
      expect(screen.getByTestId(`stay-card-${KEY_LUX}`)).toBeOnTheScreen();
      expectPriceCleared();
    });

    // TRIP-1429 — 옛 둘째 it("filter-zero '필터 초기화'도 가격대까지 푼다")은 지웠다. 0곳이면 가격대 칩이 숨어
    // filter-zero 얼굴에서 구간을 고를 길이 없다(도달 불가). filter-zero 를 거치며 구간이 풀리는지는 아래 PH-4 가,
    // onRelaxFilters 가 구간을 푸는지는 위 it(같은 콜백)이 본다.
  });

  // Q4 — 지역 선택이 dismissTo 로 **같은 결과 화면 인스턴스**에 돌아오므로(F), 로컬 state 인 가격대·
  // 검색어가 남는다. params 목을 바꿔 rerender 해 그 순간을 흉내 낸다(02a ★7).
  describe('Q4 · 지역이 바뀌면 가격대·검색어를 비운다 (TRIP-989 F · 01b Q4)', () => {
    it('다른 지역으로 돌아오면 가격대 칩이 풀리고 검색창이 빈다', async () => {
      const { rerender } = render(<StaySearchPage />, {
        wrapper: createGcZeroWrapper(),
      });
      await waitFor(() =>
        expect(screen.getByTestId(`stay-card-${KEY_LUX}`)).toBeOnTheScreen()
      );
      applyPrice('over-200k');
      fireEvent.changeText(
        screen.getByTestId('stay-search-name-input'),
        '오션'
      );
      expect(priceChip()).toBeSelected();

      mockSearchParams = { region: '무주' };
      rerender(<StaySearchPage />);
      // TRIP-1429 — 재조회 로딩 중엔 가격대 칩이 빠질 수 있다(01b Q2). 결과가 온 뒤 본다.
      await waitFor(() =>
        expect(screen.getByTestId(`stay-card-${KEY_LUX}`)).toBeOnTheScreen()
      );

      expectPriceCleared();
      expect(screen.getByTestId('stay-search-name-input')).toHaveDisplayValue(
        ''
      );
    });

    // TRIP-1429 B4 — 조건만 바꾼 rerender 가 곧 [필터] 적용 재조회다. 재조회 로딩 동안 목록이 비어(sidoItems=[])
    // "가격 있는 숙소 0곳"처럼 보여도 구간을 지우면 안 된다 — 리셋은 조회가 끝난 결과에서만(01b Q2).
    it('짝: 지역은 그대로이고 다른 조건만 바뀌면 재조회 로딩을 거쳐도 가격대·검색어가 남는다', async () => {
      const { rerender } = render(<StaySearchPage />, {
        wrapper: createGcZeroWrapper(),
      });
      await waitFor(() =>
        expect(screen.getByTestId(`stay-card-${KEY_LUX}`)).toBeOnTheScreen()
      );
      applyPrice('over-200k');
      fireEvent.changeText(
        screen.getByTestId('stay-search-name-input'),
        '오션'
      );
      expect(priceChip()).toBeSelected();

      mockSearchParams = { region: '부산', amenity: '오션뷰' };
      rerender(<StaySearchPage />);
      // 앵커 — 재조회 로딩 창을 실제로 지난다.
      expect(screen.getByTestId('stay-search-loading')).toBeOnTheScreen();
      await waitFor(() =>
        expect(screen.getByTestId(`stay-card-${KEY_LUX}`)).toBeOnTheScreen()
      );

      expect(priceChip()).toBeSelected();
      expect(
        within(priceChip()).getByText(bucketLabel('over-200k'))
      ).toBeOnTheScreen();
      expect(screen.queryByTestId(`stay-card-${KEY_CHEAP}`)).toBeNull();
      expect(screen.getByTestId('stay-search-name-input')).toHaveDisplayValue(
        '오션'
      );
    });

    // TRIP-1273(AC-F7 · 브리프 §9 ①) — 동명 구는 이름이 같아 이름 비교로는 "지역 바뀜"이 안 보인다.
    // 서울 강서구 → 부산 강서구로 바꾸면 코드가 달라지므로 가격대·검색어가 비워져야 한다. 표본 응답(CHEAP·LUX)엔
    // 주소가 없어 시도 필터가 카드를 지우지 않는다(fail-open, ★10).
    it('동명 구 · 이름은 같고 코드가 바뀌면(서울 강서구 → 부산 강서구) 가격대·검색어를 비운다', async () => {
      mockSearchParams = {
        region: '강서구',
        regionCode: '11500',
        sido: '서울특별시',
      };
      const { rerender } = render(<StaySearchPage />, {
        wrapper: createGcZeroWrapper(),
      });
      await waitFor(() =>
        expect(screen.getByTestId(`stay-card-${KEY_LUX}`)).toBeOnTheScreen()
      );
      applyPrice('over-200k');
      fireEvent.changeText(
        screen.getByTestId('stay-search-name-input'),
        '오션'
      );
      expect(priceChip()).toBeSelected();

      mockSearchParams = {
        region: '강서구',
        regionCode: '26440',
        sido: '부산광역시',
      };
      rerender(<StaySearchPage />);
      await waitFor(() =>
        expect(screen.getByTestId(`stay-card-${KEY_LUX}`)).toBeOnTheScreen()
      );

      expectPriceCleared();
      expect(screen.getByTestId('stay-search-name-input')).toHaveDisplayValue(
        ''
      );
    });
  });

  // TRIP-1429 결정 ① — 가격은 클라에서만 거른다(계약에 가격 파라미터 없음). 지금 목록(시도 후처리 뒤)에 가격 있는
  // 숙소가 하나도 없으면 가격대 필터는 "전부 제외"만 하므로 칩을 숨긴다(BR-U1-14 · Q-031). 숨길 때 고른 구간이
  // 남아 있으면 안 보이는 필터가 목록을 0곳으로 만든다 — 조회가 끝난 결과에서 'all' 로 되돌린다(01b Q2).
  describe('PH · 가격 있는 숙소가 없으면 가격대 칩을 숨긴다 (B1~B4 · BR-U1-14 · 01b Q2)', () => {
    const NULL_A: StayItem = {
      ...CHEAP,
      externalId: 'null-a',
      name: '가격 미확인 한옥',
      price: null,
    };
    const NULL_B: StayItem = {
      ...LUX,
      externalId: 'null-b',
      name: '가격 미확인 펜션',
      price: null,
    };
    // amount 0 은 "가격 있음"이다(formatPrice 와 같은 `== null` 존재 판정 — falsy 로 접지 않는다).
    const ZERO: StayItem = {
      ...CHEAP,
      externalId: 'zero',
      name: '무료 체험 스테이',
      price: { amount: 0, currency: 'KRW' },
    };
    const KEY_NULL_A = `${NULL_A.externalSource}:${NULL_A.externalId}`;
    const KEY_NULL_B = `${NULL_B.externalSource}:${NULL_B.externalId}`;
    const KEY_ZERO = `${ZERO.externalSource}:${ZERO.externalId}`;

    /** 요청 URL 의 amenity 유무로 응답을 가른다 — [필터] 적용(조건만 바뀐 재조회)을 흉내 낸다. */
    function respondByAmenity(
      withoutAmenity: StayItem[],
      withAmenity: () => Response
    ): void {
      server.use(
        http.get(`${BASE}/stays/search`, ({ request }) =>
          new URL(request.url).searchParams.getAll('amenity').length > 0
            ? withAmenity()
            : HttpResponse.json({
                items: withoutAmenity,
                degraded: false,
                filterZeroReasons: [],
              })
        )
      );
    }

    /** 조건이 바뀐 재조회가 끝날 때까지 기다린다 — 로딩 창을 지난 것을 먼저 보고(앵커), 끝난 뒤 얼굴을 단언한다.
     * 결과 카드를 기다리면 구현이 틀렸을 때 상한까지 기다리다 시간 초과로만 죽어 무엇이 틀렸는지 안 보인다. */
    async function waitRefetched(): Promise<void> {
      expect(screen.getByTestId('stay-search-loading')).toBeOnTheScreen();
      await waitFor(() =>
        expect(
          screen.queryByTestId('stay-search-loading')
        ).not.toBeOnTheScreen()
      );
    }

    function itemsResponse(items: StayItem[]): Response {
      return HttpResponse.json({
        items,
        degraded: false,
        filterZeroReasons: [],
      });
    }

    it('PH-1 · 목록이 전부 가격 미확인이면 가격대 칩이 없고, 지역·필터 칩은 그대로다', async () => {
      server.use(
        http.get(`${BASE}/stays/search`, () => itemsResponse([NULL_A, NULL_B]))
      );

      render(<StaySearchPage />, { wrapper: createGcZeroWrapper() });
      // 앵커 — 결과가 도착했다(로딩 중이라 칩이 없는 것과 구분).
      await waitFor(() =>
        expect(screen.getByTestId(`stay-card-${KEY_NULL_A}`)).toBeOnTheScreen()
      );

      expect(screen.queryByTestId('stay-search-filter-price')).toBeNull();
      expect(screen.getByTestId('stay-search-filter-region')).toBeOnTheScreen();
      expect(screen.getByTestId('stay-search-filter-more')).toBeOnTheScreen();
    });

    it('PH-2 · 가격 있는 숙소가 하나라도 있으면(0원 포함) 칩이 있고 구간 필터가 지금처럼 걸린다', async () => {
      server.use(
        http.get(`${BASE}/stays/search`, () => itemsResponse([ZERO, NULL_A]))
      );
      render(<StaySearchPage />, { wrapper: createGcZeroWrapper() });
      await waitFor(() =>
        expect(screen.getByTestId(`stay-card-${KEY_ZERO}`)).toBeOnTheScreen()
      );

      applyPrice('under-100k');

      expect(priceChip()).toBeSelected();
      expect(screen.getByTestId(`stay-card-${KEY_ZERO}`)).toBeOnTheScreen();
      expect(screen.queryByTestId(`stay-card-${KEY_NULL_A}`)).toBeNull();
    });

    it('PH-3 · 구간을 고른 뒤 목록이 가격 미확인만으로 바뀌면 칩이 숨고 구간이 "전체"로 돌아간다', async () => {
      respondByAmenity([CHEAP, LUX], () => itemsResponse([NULL_A, NULL_B]));
      const { rerender } = render(<StaySearchPage />, {
        wrapper: createGcZeroWrapper(),
      });
      await waitFor(() =>
        expect(screen.getByTestId(`stay-card-${KEY_LUX}`)).toBeOnTheScreen()
      );
      applyPrice('over-200k');
      expect(priceChip()).toBeSelected();

      // 실행 — [필터] 적용으로 조건이 바뀐다 → 가격 미확인 두 곳이 온다.
      mockSearchParams = { region: '부산', amenity: '오션뷰' };
      rerender(<StaySearchPage />);

      await waitRefetched();

      // 안 보이는 구간이 목록을 0곳으로 만들지 않는다 — 두 곳이 다 보이고 헤더도 전체 수다.
      expect(screen.getByTestId(`stay-card-${KEY_NULL_A}`)).toBeOnTheScreen();
      expect(screen.getByTestId(`stay-card-${KEY_NULL_B}`)).toBeOnTheScreen();
      expect(screen.queryByTestId('stay-search-filter-price')).toBeNull();
      expect(screen.getByTestId('stay-search-header')).toHaveTextContent(
        /· 2곳/
      );

      // 칩이 다시 나타날 때 옛 구간이 되살아나지 않는다 — 숨김은 '전체'로의 리셋이었다.
      mockSearchParams = { region: '부산' };
      rerender(<StaySearchPage />);
      await waitRefetched();
      expectPriceCleared();
      expect(screen.getByTestId(`stay-card-${KEY_CHEAP}`)).toBeOnTheScreen();
      expect(screen.getByTestId(`stay-card-${KEY_LUX}`)).toBeOnTheScreen();
    });

    it('PH-4 · filter-zero(0곳)를 거치면 구간이 풀린다 — [필터 초기화]를 누르지 않아도', async () => {
      respondByAmenity([CHEAP, LUX], () =>
        HttpResponse.json(FILTER_ZERO_RESPONSE)
      );
      const { rerender } = render(<StaySearchPage />, {
        wrapper: createGcZeroWrapper(),
      });
      await waitFor(() =>
        expect(screen.getByTestId(`stay-card-${KEY_LUX}`)).toBeOnTheScreen()
      );
      applyPrice('over-200k');
      expect(priceChip()).toBeSelected();

      mockSearchParams = { region: '부산', amenity: '오션뷰' };
      rerender(<StaySearchPage />);
      await waitRefetched();
      expect(screen.getByTestId('stay-search-filterzero')).toBeOnTheScreen();
      expect(screen.queryByTestId('stay-search-filter-price')).toBeNull();

      // 필터 시트에서 조건을 뺀 것과 같다(초기화 버튼은 스스로 구간을 풀어 리셋 규칙을 가리므로 쓰지 않는다).
      mockSearchParams = { region: '부산' };
      rerender(<StaySearchPage />);
      await waitRefetched();
      expectPriceCleared();
      expect(screen.getByTestId(`stay-card-${KEY_CHEAP}`)).toBeOnTheScreen();
    });

    it('PH-5 · 재조회가 오류 얼굴을 거쳐도 고른 구간은 남는다 — 오류는 "가격 없음"이 아니다', async () => {
      let failWithAmenity = true;
      respondByAmenity([CHEAP, LUX], () =>
        failWithAmenity
          ? new HttpResponse(null, { status: 500 })
          : itemsResponse([CHEAP, LUX])
      );
      const { rerender } = render(<StaySearchPage />, {
        wrapper: createGcZeroWrapper(),
      });
      await waitFor(() =>
        expect(screen.getByTestId(`stay-card-${KEY_LUX}`)).toBeOnTheScreen()
      );
      applyPrice('over-200k');
      expect(priceChip()).toBeSelected();

      mockSearchParams = { region: '부산', amenity: '오션뷰' };
      rerender(<StaySearchPage />);
      await waitFor(() =>
        expect(screen.getByTestId('stay-search-error')).toBeOnTheScreen()
      );

      failWithAmenity = false;
      fireEvent.press(screen.getByTestId('stay-search-error-retry'));
      await waitFor(() =>
        expect(screen.getByTestId(`stay-card-${KEY_LUX}`)).toBeOnTheScreen()
      );

      expect(priceChip()).toBeSelected();
      expect(
        within(priceChip()).getByText(bucketLabel('over-200k'))
      ).toBeOnTheScreen();
      expect(screen.queryByTestId(`stay-card-${KEY_CHEAP}`)).toBeNull();
    });
  });

  // B안(2026-11-01) — 지운 StaySearchScreen.test.tsx 의 이름 0건 + 가격대만 걸린 조합(TRIP-935)을 조작으로 만든다.
  it('가격대만 건 채 이름 검색이 0곳을 만들면 [필터 초기화]도 보인다 (TRIP-935)', async () => {
    // 준비
    render(<StaySearchPage />, { wrapper: createGcZeroWrapper() });
    await waitFor(() =>
      expect(screen.getByTestId(`stay-card-${KEY_LUX}`)).toBeOnTheScreen()
    );
    applyPrice('over-200k');

    // 실행 — 남은 카드(오션 스위트)에 없는 이름
    fireEvent.changeText(
      screen.getByTestId('stay-search-name-input'),
      '없는숙소'
    );

    // 단언
    expect(screen.getByTestId('stay-search-name-empty')).toBeOnTheScreen();
    expect(
      screen.getByTestId('stay-search-name-empty-reset')
    ).toBeOnTheScreen();
  });
});

// 옛 StaySearchPage.save — TRIP-417
describe('저장 하트 (옛 .save)', () => {
  /**
   * TRIP-417 AC-1·AC-2·AC-3·AC-7·AC-8 (배선) — e02 카드 하트가 실제로 서버 요청·라우팅에 이어진다는 증거.
   * 화면은 라우터·훅을 모르므로(FSD 경계), 하트 press가 진짜로 `POST/DELETE /saved-stays`·초기 채움·
   * 미인증 로그인 이동으로 이어지는지는 이 배선 층에서만 확인할 수 있다.
   *
   * 무엇을 보장하나:
   *  - **P1 (AC-1)** 미담김 하트 press → `POST /saved-stays`가 **buildSaveStayRequest 본문**(MAP_SEARCH·
   *    좌표 보유 시 coordConfirmed:true, TRIP-600)으로 나가고, 응답 전 낙관적으로 찬 하트가 되며, 성공 후 담은 목록을 다시 받는다.
   *  - **P2 (AC-2)** 담김 하트 press → 매칭 **savedStayId**로 `DELETE /saved-stays/{id}`가 나간다(externalId 아님).
   *  - **P3 (AC-3)** 진입 시 `GET /saved-stays`와 externalSource+externalId로 매칭해 초기 채움을 그린다
   *    (외부키 null인 핀·수동 저장은 무시).
   *  - **P4 (AC-7)** 게스트는 `GET /saved-stays`·`POST` 0건이고, 누름은 `router.push('/(auth)/login')`로 간다.
   *  - **P5 (AC-8)** 응답 대기 중 재누름해도 `POST`는 1건뿐(연타 중복 요청 없음).
   *
   * 인프라: `StaySearchPage.emptyCta.integration.test.tsx`의 expo-router 목 + `savedPlaces.integration.test.tsx`의
   * observedHits/POST 본문 관찰을 복제(공용화 안 함 — 리포 관례). 인증은 `@/shared/api/tokenManager`의
   * set/clear로 구동(`getAccessToken() !== null`을 렌더 시점 읽는 PlaceExplorePage seam).
   */

  /** 검색결과 카드 2건(A·B). */
  const ITEM_A: StayItem = {
    externalSource: 'NAVER',
    externalId: 's1',
    name: '해운대 그랜드 호텔',
    lat: 35.1587,
    lng: 129.1604,
    region: '해운대',
    amenities: ['ocean'],
    stayType: 'HOTEL',
    price: { amount: 30000, currency: 'KRW' },
  };
  const ITEM_B: StayItem = {
    externalSource: 'NAVER',
    externalId: 's2',
    name: '서면 시티 호텔',
    lat: 35.1577,
    lng: 129.0594,
    region: '서면',
    amenities: ['wifi'],
    stayType: 'HOTEL',
    price: { amount: 10000, currency: 'KRW' },
  };
  const KEY_A = `${ITEM_A.externalSource}:${ITEM_A.externalId}`;
  const KEY_B = `${ITEM_B.externalSource}:${ITEM_B.externalId}`;

  const SEARCH_RESPONSE = {
    items: [ITEM_A, ITEM_B],
    degraded: false,
    filterZeroReasons: [],
  };

  const SAVED_ID_A = 'aaaaaaaa-1111-1111-1111-111111111111';
  const NEW_SAVED_ID = '99999999-9999-9999-9999-999999999999';

  /** buildSaveStayRequest(ITEM_A)가 내야 할 본문 — 정본 결정(MAP_SEARCH·좌표 보유 시 coordConfirmed:true,
   * TRIP-600 INV-U1-08 재정의)을 이 배선 층에서 리터럴로 한 번 더 못 박는다(순수 함수 단위 테스트 U9와 별개로 실배선 확인). */
  const EXPECTED_POST_A = {
    name: '해운대 그랜드 호텔',
    registerRoute: 'MAP_SEARCH',
    coordConfirmed: true,
    externalSource: 'NAVER',
    externalId: 's1',
    lat: 35.1587,
    lng: 129.1604,
  };

  /** openapi SavedStay.required + 외부키를 채운 서버 담기 기록. */
  function savedFrom(item: StayItem, savedStayId: string): SavedStay {
    return {
      savedStayId,
      name: item.name,
      coordConfirmed: false,
      linkedTripIds: [],
      registerRoute: 'MAP_SEARCH',
      externalSource: item.externalSource,
      externalId: item.externalId,
      lat: item.lat,
      lng: item.lng,
      createdAt: '2026-08-01T00:00:00Z',
      updatedAt: '2026-08-01T00:00:00Z',
    };
  }

  const hitLog = createHitLog(server);
  let postedBodies: unknown[] = [];

  function hitCount(needle: string): number {
    return hitLog.count(needle);
  }

  beforeAll(() => hitLog.attach());

  beforeEach(() => {
    hitLog.reset();
    postedBodies = [];
    mockSearchParams = { region: '부산' };
    mockPush.mockClear();
    clearAccessToken();
    // GET /saved-stays는 항상 등록해 둔다 — 게스트에서 잘못 나가면 throw가 아니라 hitCount로
    // 잡히게(P4의 "0건"이 깨끗한 red가 되도록).
    server.use(
      http.get(`${BASE}/stays/search`, () =>
        HttpResponse.json(SEARCH_RESPONSE)
      ),
      http.get(`${BASE}/saved-stays`, () => HttpResponse.json([]))
    );
  });

  describe('P1 · 담기 — POST 본문·낙관·무효화 (AC-1)', () => {
    it('미담김 하트 press → buildSaveStayRequest 본문으로 POST + 낙관적 찬 하트 + 성공 후 재조회', async () => {
      // 준비 — 로그인 + 담은 목록 비어 있음. POST 응답은 문 뒤에 세운다.
      setAccessToken('valid-access');
      const gate = createGate();
      server.use(
        http.post(`${BASE}/saved-stays`, async ({ request }) => {
          postedBodies.push(await request.json());
          await gate.opened;
          return HttpResponse.json(savedFrom(ITEM_A, NEW_SAVED_ID), {
            status: 201,
          });
        })
      );
      render(<StaySearchPage />, { wrapper: createGcZeroWrapper() });
      // 카드 A의 빈 하트가 뜰 때까지 기다린다(GET 두 건 도착).
      await waitFor(() =>
        expect(
          screen.getByTestId(`stay-card-save-${KEY_A}-outline`)
        ).toBeOnTheScreen()
      );

      // 실행 — 하트 A press.
      fireEvent.press(screen.getByTestId(`stay-card-save-${KEY_A}`));

      // 단언 ① — POST가 정확한 본문으로 나갔다(MAP_SEARCH·좌표 보유 시 coordConfirmed:true 실배선, TRIP-600).
      await waitFor(() => expect(postedBodies).toHaveLength(1));
      expect(postedBodies[0]).toEqual(EXPECTED_POST_A);

      // 단언 ② — 응답 전(문 닫힘)에 이미 찬 하트다(낙관).
      await waitFor(() =>
        expect(
          screen.getByTestId(`stay-card-save-${KEY_A}-filled`)
        ).toBeOnTheScreen()
      );
      expect(screen.getByTestId(`stay-card-save-${KEY_A}`)).toBeSelected();

      // 실행 ② — 문 열기 → 성공 → 담은 목록 무효화.
      gate.release();
      await waitFor(() => expect(hitCount('GET /api/v1/saved-stays')).toBe(2));
    });
  });

  describe('P2 · 해제 — savedStayId로 DELETE (AC-2)', () => {
    it('담김 하트 press → 매칭 savedStayId로 DELETE (externalId·key 경로 아님) + 낙관 빈 하트', async () => {
      // 준비 — 로그인 + A가 이미 담김. DELETE 응답을 문 뒤에 세운다(P1·P5의 POST 게이트와 동형).
      // 게이트가 필요한 이유: 해제 성공은 담은 목록을 무효화(refetch)하는데, 이 GET 목은 상태를
      // 지니지 않아 재조회에 다시 [A 담김]을 돌려준다 → 낙관 빈 하트가 즉시 찬 하트로 되돌아간다.
      // 그래서 응답 전(문 닫힘) transient 시점에 빈 하트를 결정론적으로 관찰한다.
      setAccessToken('valid-access');
      const gate = createGate();
      server.use(
        http.get(`${BASE}/saved-stays`, () =>
          HttpResponse.json([savedFrom(ITEM_A, SAVED_ID_A)])
        ),
        http.delete(`${BASE}/saved-stays/:savedStayId`, async () => {
          await gate.opened;
          return new HttpResponse(null, { status: 204 });
        })
      );
      render(<StaySearchPage />, { wrapper: createGcZeroWrapper() });
      // 초기 채움(AC-3 겸) — A가 찬 하트로 뜬다.
      await waitFor(() =>
        expect(
          screen.getByTestId(`stay-card-save-${KEY_A}-filled`)
        ).toBeOnTheScreen()
      );

      // 실행 — 하트 A press.
      fireEvent.press(screen.getByTestId(`stay-card-save-${KEY_A}`));

      // 단언 ① — 담기 기록 id로 나갔다(요청은 문 뒤 대기 중이지만 request:start로 관찰된다).
      await waitFor(() =>
        expect(hitCount(`DELETE /api/v1/saved-stays/${SAVED_ID_A}`)).toBe(1)
      );
      // 단언 ② (부정 짝) — externalId·key를 그대로 경로에 넣지 않았다.
      expect(hitCount(`DELETE /api/v1/saved-stays/${ITEM_A.externalId}`)).toBe(
        0
      );
      expect(hitCount(`DELETE /api/v1/saved-stays/${KEY_A}`)).toBe(0);
      // 단언 ③ — 응답 전(문 닫힘)에 이미 낙관적으로 빈 하트다. 무효화가 아직 안 돌아 되돌림이 없다.
      await waitFor(() =>
        expect(
          screen.getByTestId(`stay-card-save-${KEY_A}-outline`)
        ).toBeOnTheScreen()
      );

      // 정리 — 문 열기 → 해제 성공 → 담은 목록 무효화(재요청)로 대기 중 요청을 매듭짓는다.
      gate.release();
      await waitFor(() => expect(hitCount('GET /api/v1/saved-stays')).toBe(2));
    });
  });

  describe('P3 · 초기 채움 매칭키 (AC-3)', () => {
    it('externalSource+externalId로 매칭해 A만 찬 하트이고, 외부키 null 저장은 무시된다', async () => {
      // 준비 — A는 담김, 그리고 핀·수동 등록(외부키 null)도 하나 있음.
      setAccessToken('valid-access');
      const pinSaved: SavedStay = {
        savedStayId: 'pin-1',
        name: '직접 등록한 숙소',
        coordConfirmed: true,
        linkedTripIds: [],
        registerRoute: 'PIN',
        externalSource: null,
        externalId: null,
        lat: 35.1,
        lng: 129.0,
        createdAt: '2026-08-01T00:00:00Z',
        updatedAt: '2026-08-01T00:00:00Z',
      };
      server.use(
        http.get(`${BASE}/saved-stays`, () =>
          HttpResponse.json([savedFrom(ITEM_A, SAVED_ID_A), pinSaved])
        )
      );
      render(<StaySearchPage />, { wrapper: createGcZeroWrapper() });

      // 단언 — A는 찬 하트+selected, B는 빈 하트+not selected(핀 저장은 어느 카드와도 매칭 안 됨).
      await waitFor(() =>
        expect(
          screen.getByTestId(`stay-card-save-${KEY_A}-filled`)
        ).toBeOnTheScreen()
      );
      expect(screen.getByTestId(`stay-card-save-${KEY_A}`)).toBeSelected();
      expect(
        screen.getByTestId(`stay-card-save-${KEY_B}-outline`)
      ).toBeOnTheScreen();
      expect(screen.getByTestId(`stay-card-save-${KEY_B}`)).not.toBeSelected();
    });
  });

  describe('P4 · 미인증 — 요청 미전송 + 로그인 이동 (AC-7)', () => {
    it('게스트는 GET/POST 0건이고, 하트 press는 /(auth)/login으로 push한다', async () => {
      // 준비 — 토큰 없음(게스트).
      clearAccessToken();
      render(<StaySearchPage />, { wrapper: createGcZeroWrapper() });
      // 카드가 뜰 때까지(검색 GET는 인증과 무관) — 빈 하트.
      await waitFor(() =>
        expect(
          screen.getByTestId(`stay-card-save-${KEY_A}-outline`)
        ).toBeOnTheScreen()
      );

      // 단언 ① — 담은 목록 조회는 아예 안 나간다(enabled:isAuthed).
      expect(hitCount('GET /api/v1/saved-stays')).toBe(0);

      // 실행 — 하트 press.
      fireEvent.press(screen.getByTestId(`stay-card-save-${KEY_A}`));

      // 단언 ② — 로그인 유도로 간다(죽은 버튼이 아니다).
      await waitFor(() =>
        expect(mockPush).toHaveBeenCalledWith('/(auth)/login')
      );
      // 단언 ③ — 담기 요청은 나가지 않았고, 하트는 여전히 빈 상태다.
      expect(hitCount('POST /api/v1/saved-stays')).toBe(0);
      expect(
        screen.getByTestId(`stay-card-save-${KEY_A}-outline`)
      ).toBeOnTheScreen();
    });
  });

  describe('P5 · 연타 가드 (AC-8)', () => {
    it('응답 대기 중 하트를 다시 눌러도 POST는 1건뿐이다', async () => {
      // 준비 — 로그인 + POST를 문 뒤에 세운다.
      setAccessToken('valid-access');
      const gate = createGate();
      server.use(
        http.post(`${BASE}/saved-stays`, async () => {
          await gate.opened;
          return HttpResponse.json(savedFrom(ITEM_A, NEW_SAVED_ID), {
            status: 201,
          });
        })
      );
      render(<StaySearchPage />, { wrapper: createGcZeroWrapper() });
      await waitFor(() =>
        expect(
          screen.getByTestId(`stay-card-save-${KEY_A}-outline`)
        ).toBeOnTheScreen()
      );

      // 실행 ① — 첫 press로 요청이 나가고 하트가 대기(disabled) 상태가 된다.
      fireEvent.press(screen.getByTestId(`stay-card-save-${KEY_A}`));
      await waitFor(() =>
        expect(screen.getByTestId(`stay-card-save-${KEY_A}`)).toBeDisabled()
      );

      // 실행 ② — 대기 중 다시 press(비활성이라 무동작).
      fireEvent.press(screen.getByTestId(`stay-card-save-${KEY_A}`));

      // 실행 ③ — 문 열어 완료시킨다.
      gate.release();
      await waitFor(() =>
        expect(screen.getByTestId(`stay-card-save-${KEY_A}`)).not.toBeDisabled()
      );

      // 단언 — 연타에도 POST는 딱 한 번만 나갔다.
      expect(hitCount('POST /api/v1/saved-stays')).toBe(1);
    });
  });
});

// 옛 StaySearchPage.states — AC-11·AC-12 (INV-4 재시도)
describe('상태별 재시도·딥링크 파라미터 (옛 .states)', () => {
  afterEach(expectNoRouterCall);

  /**
   * AC-11(재시도 실배선) · AC-12(딥링크 파라미터) — `StaySearchPage`가 `resolveStaySearchState`가
   * 만든 상태를 실제 서버 응답·재요청과 함께 배선한다는 증거.
   *
   * 무엇을 보장하나: partial-failure·error 화면의 재시도 버튼을 누르면 `/stays/search`로 진짜
   * 요청이 한 번 더 나가고(AC-11, `onRetry`=`refetch` 실배선), `useLocalSearchParams`의
   * `amenity`·`stayType`이 나가는 URL 쿼리에 그대로 실린다(AC-12). 인프라(msw·mock·wrapper)는
   * `StaySearchPage.integration.test.tsx`에서 그대로 복사한다(공용화하지 않는 것이 리포 관례).
   */

  /** partial-failure 모양 1건 응답 — degraded:true라 F5-1의 배너가 뜬다. */
  const FIXTURE = {
    items: [
      {
        externalSource: 'NAVER',
        externalId: 'jeju-1',
        name: '테스트 스테이',
        lat: 33.45,
        lng: 126.57,
        region: 'jeju',
        amenities: ['ocean'],
        stayType: 'HOTEL',
        price: { amount: 50000, currency: 'KRW' },
      },
    ],
    degraded: true,
    filterZeroReasons: [],
  };

  /** 나가는 요청의 최종 URL 전부(직렬화가 끝난 뒤 값 — msw만 이걸 관찰할 수 있다). */
  let observedUrls: string[] = [];

  function onRequestStart({ request }: { request: Request }): void {
    observedUrls.push(request.url);
  }

  beforeAll(() => {
    server.events.on('request:start', onRequestStart);
  });
  afterAll(() => {
    server.events.removeListener('request:start', onRequestStart);
  });

  beforeEach(() => {
    observedUrls = [];
    mockSearchParams = {};
    // handlers.ts에 /stays/search 핸들러가 없다 — afterEach의 resetHandlers()가 지우므로
    // 매 테스트마다 다시 건다(§5 ★11).
    server.use(
      http.get(`${BASE}/stays/search`, () => HttpResponse.json(FIXTURE))
    );
  });

  function staysHits(): string[] {
    return observedUrls.filter(
      (raw) => new URL(raw).pathname === '/api/v1/stays/search'
    );
  }

  describe('StaySearchPage — partial-failure 재시도가 실제로 재요청한다 (AC-11)', () => {
    it('재시도 버튼을 누르면 /stays/search로 요청이 한 번 더 나간다', async () => {
      render(<StaySearchPage />, { wrapper: createGcZeroWrapper() });
      await waitFor(() =>
        expect(
          screen.getByTestId('stay-search-partialfailure')
        ).toBeOnTheScreen()
      );
      // 누르기 전 짝 — 이게 없으면 아래 "2건"이 재요청인지 최초 요청 2번인지 구분이 안 된다.
      expect(staysHits()).toHaveLength(1);

      fireEvent.press(screen.getByTestId('stay-search-partialfailure-retry'));

      await waitFor(() => expect(staysHits()).toHaveLength(2));
    });
  });

  describe('StaySearchPage — error 재시도가 실제로 재요청한다 (AC-11)', () => {
    it('500 응답 후 재시도 버튼을 누르면 요청이 한 번 더 나간다', async () => {
      // beforeEach가 건 200 핸들러 위에 이 it 안에서 500을 덮어쓴다 — 뒤에 건 것이
      // 이긴다(§5 ★11).
      server.use(
        http.get(
          `${BASE}/stays/search`,
          () => new HttpResponse(null, { status: 500 })
        )
      );

      render(<StaySearchPage />, { wrapper: createGcZeroWrapper() });
      await waitFor(() =>
        expect(screen.getByTestId('stay-search-error')).toBeOnTheScreen()
      );
      expect(staysHits()).toHaveLength(1);

      fireEvent.press(screen.getByTestId('stay-search-error-retry'));

      await waitFor(() => expect(staysHits()).toHaveLength(2));
    });
  });

  describe('StaySearchPage — 딥링크 파라미터가 요청 URL에 실린다 (AC-12)', () => {
    const CASES: {
      name: string;
      params: { region?: string; amenity?: string; stayType?: string };
      expectedRegion: string;
      expectedAmenity: string[];
      expectedStayType: string[];
    }[] = [
      {
        name: '파라미터 없음 — region 폴백만',
        params: {},
        expectedRegion: '부산',
        expectedAmenity: [],
        expectedStayType: [],
      },
      {
        name: 'amenity 하나',
        params: { region: '부산', amenity: '조식' },
        expectedRegion: '부산',
        expectedAmenity: ['조식'],
        expectedStayType: [],
      },
      {
        name: 'stayType 하나',
        params: { region: '부산', stayType: 'HOTEL' },
        expectedRegion: '부산',
        expectedAmenity: [],
        expectedStayType: ['HOTEL'],
      },
    ];

    it.each(CASES)(
      '$name',
      async ({ params, expectedRegion, expectedAmenity, expectedStayType }) => {
        mockSearchParams = params;

        render(<StaySearchPage />, { wrapper: createGcZeroWrapper() });
        await waitFor(() => expect(staysHits().length).toBeGreaterThan(0));

        // 짝 — 호출이 정확히 1건 없으면 아래 URL 단언이 공허해진다.
        expect(staysHits()).toHaveLength(1);
        const url = new URL(staysHits()[0]);
        expect(url.searchParams.get('region')).toBe(expectedRegion);
        expect(url.searchParams.getAll('amenity')).toEqual(expectedAmenity);
        expect(url.searchParams.getAll('stayType')).toEqual(expectedStayType);
        // 브래킷 없음(선례 계승) — axios가 amenity=A&amenity=B로 직렬화한다.
        expect(url.searchParams.getAll('amenity[]')).toEqual([]);
      }
    );
  });
});

describe('이름검색 0건 탈출구 (TRIP-935)', () => {
  /**
   * 이름검색은 클라에서 거르므로 "이름 + 유형 필터"로 0곳이 되면 서버 filter-zero 카드가 나올 수
   * 없다(서버는 리조트를 돌려줬고, 화면이 "호텔"로 좁혀 0건). 그 막다른 길에 버튼을 둔다:
   *  - [검색어 지우기] → 검색창이 비고 목록이 다시 보인다.
   *  - [필터 초기화](필터가 걸렸을 때만) → 필터 두 키를 비워 재조회 → 이름에 맞는 숙소가 보인다.
   * 서버 목은 stayType 쿼리가 있으면 리조트만, 없으면 호텔까지 돌려준다.
   */

  const RESORT: StayItem = {
    externalSource: 'NAVER',
    externalId: 'resort',
    name: '기장 오션 리조트',
    lat: 35.2,
    lng: 129.2,
    region: '부산',
    amenities: [],
    stayType: 'RESORT',
    price: { amount: 180000, currency: 'KRW' },
  };
  const HOTEL: StayItem = {
    externalSource: 'NAVER',
    externalId: 'hotel',
    name: '해운대 호텔',
    lat: 35.1,
    lng: 129.1,
    region: '부산',
    amenities: [],
    stayType: 'HOTEL',
    price: { amount: 120000, currency: 'KRW' },
  };
  const KEY_RESORT = `${RESORT.externalSource}:${RESORT.externalId}`;
  const KEY_HOTEL = `${HOTEL.externalSource}:${HOTEL.externalId}`;

  beforeEach(() => {
    server.use(
      http.get(`${BASE}/stays/search`, ({ request }) => {
        const filtered =
          new URL(request.url).searchParams.getAll('stayType').length > 0;
        return HttpResponse.json({
          items: filtered ? [RESORT] : [HOTEL, RESORT],
          degraded: false,
          filterZeroReasons: [],
        });
      }),
      http.get(`${BASE}/saved-stays`, () => HttpResponse.json([]))
    );
  });
  // 최상위 beforeEach 는 mockClear 라 구현을 안 지운다 — 아래 mockImplementation 이 다른 describe 로 새지 않게.
  afterEach(() => mockSetParams.mockReset());

  /** "호텔"을 쳐서 이름 0건 카드가 뜨게 한다. */
  async function typeHotelUntilNameEmpty(): Promise<void> {
    await waitFor(() =>
      expect(screen.getByTestId(`stay-card-${KEY_RESORT}`)).toBeOnTheScreen()
    );
    fireEvent.changeText(screen.getByTestId('stay-search-name-input'), '호텔');
    expect(screen.getByTestId('stay-search-name-empty')).toBeOnTheScreen();
  }

  it('이름 + 유형 필터 0건 → 두 버튼이 보이고, 검색어 지우기는 목록을 되살린다', async () => {
    // 준비: 리조트 필터가 걸린 채 "호텔" 검색.
    mockSearchParams = { region: '부산', stayType: 'RESORT' };
    render(<StaySearchPage />, { wrapper: createGcZeroWrapper() });
    await typeHotelUntilNameEmpty();
    expect(
      screen.getByTestId('stay-search-name-empty-reset')
    ).toBeOnTheScreen();

    // 실행
    // 실기 RN 은 onPress(눌림이벤트)로 부른다 — 이벤트를 넘겨야 "화살표 감싸기 해제 → 이벤트가 검색어로
    // 흘러 query.trim 크래시" 회귀가 잡힌다(인자 없는 press 는 undefined → ?? '' 로 덮여 green).
    fireEvent.press(screen.getByTestId('stay-search-name-empty-clear'), {
      nativeEvent: {},
    });

    // 단언: 검색창이 비고 리조트 카드가 돌아온다(필터는 그대로 — setParams 0회).
    expect(screen.getByTestId('stay-search-name-input')).toHaveDisplayValue('');
    expect(screen.getByTestId(`stay-card-${KEY_RESORT}`)).toBeOnTheScreen();
    expect(screen.queryByTestId('stay-search-name-empty')).toBeNull();
    expect(mockSetParams).not.toHaveBeenCalled();
  });

  it('필터 초기화는 필터를 풀어 재조회하고, 이름에 맞는 숙소가 보인다', async () => {
    // 준비: setParams 가 실제 라우터처럼 URL params 를 바꾸게 한다(rerender 로 반영).
    mockSearchParams = { region: '부산', stayType: 'RESORT' };
    mockSetParams.mockImplementation((next: Record<string, unknown>) => {
      mockSearchParams = { ...mockSearchParams, ...next };
    });
    const { rerender } = render(<StaySearchPage />, {
      wrapper: createGcZeroWrapper(),
    });
    await typeHotelUntilNameEmpty();

    // 실행
    fireEvent.press(screen.getByTestId('stay-search-name-empty-reset'), {
      nativeEvent: {},
    });
    rerender(<StaySearchPage />);

    // 단언: 필터 두 키를 비웠고, 재조회 결과에서 "호텔" 카드가 보인다(검색어는 남는다).
    expect(mockSetParams).toHaveBeenCalledWith({ amenity: [], stayType: [] });
    await waitFor(() =>
      expect(screen.getByTestId(`stay-card-${KEY_HOTEL}`)).toBeOnTheScreen()
    );
    expect(screen.getByTestId('stay-search-name-input')).toHaveDisplayValue(
      '호텔'
    );
  });

  it('필터 없는 이름 0건 → 검색어 지우기만 보인다', async () => {
    // 준비: 필터 없음. "없는숙소"로 0건.
    mockSearchParams = { region: '부산' };
    render(<StaySearchPage />, { wrapper: createGcZeroWrapper() });
    await waitFor(() =>
      expect(screen.getByTestId(`stay-card-${KEY_HOTEL}`)).toBeOnTheScreen()
    );

    // 실행
    fireEvent.changeText(
      screen.getByTestId('stay-search-name-input'),
      '없는숙소'
    );

    // 단언
    expect(
      screen.getByTestId('stay-search-name-empty-clear')
    ).toBeOnTheScreen();
    expect(screen.queryByTestId('stay-search-name-empty-reset')).toBeNull();
  });
});

describe('🔴 TRIP-1262 · 복제 탭바는 dismissTo 로 탭에 간다 (QA F3)', () => {
  /**
   * 무엇을 보장하나: 숙소 목록(스택 화면)의 탭바로 탭을 누르면 `router.dismissTo(탭 경로)` 1회 —
   * replace 면 이 화면만 (tabs) 로 바뀌어 [(tabs)탐색, (tabs)기록] 두 겹이 남는다(QA F3).
   * 준비: 빈 검색 응답 → 실행: 기록·탐색 탭 press → 단언: dismissTo 인자 순서, replace·push 0회.
   */

  it('기록·탐색 탭 press → dismissTo(/records) · dismissTo(/explore), replace 0회', async () => {
    server.use(
      http.get(`${BASE}/stays/search`, () =>
        HttpResponse.json({ items: [], degraded: false, filterZeroReasons: [] })
      ),
      http.get(`${BASE}/saved-stays`, () => HttpResponse.json([]))
    );
    const client = newTestQueryClient({ gcTime: 0 });

    render(
      <QueryClientProvider client={client}>
        <StaySearchPage />
      </QueryClientProvider>
    );

    fireEvent.press(screen.getByTestId('shell-tabbar-tab-records'));
    // 사람이 따로 누른 두 탭이다 — 연타 가드 창(400ms)이 지난 것으로 둔다(TRIP-1282 — 탭이 가드로 감싸졌다).
    resetPressGuard();
    fireEvent.press(screen.getByTestId('shell-tabbar-tab-explore'));

    expect(mockDismissTo.mock.calls).toEqual([['/records'], ['/explore']]);
    expect(mockReplace).not.toHaveBeenCalled();
    expect(mockPush).not.toHaveBeenCalled();
  });
});

/**
 * TRIP-1273(F3 · AC-F1·F2·F4) — 동명 구 후처리 필터 배선.
 *
 * QA 실측: 지역 > 서울특별시 > 강서구를 고르면 요청은 `region=강서구` 하나만 나가고, 서버는 서울 강서구(11500)와
 * 부산 강서구(26440)를 합쳐 돌려준다(의도된 서버 동작 — 계약에 코드 파라미터가 없다). 그래서 페이지는
 * 서버에 이름을 그대로 보내고(시도를 붙이면 0건), 지역 피커가 URL 에 실어 준 `sido` 로 응답을 거른다.
 *
 * 준비: URL params + 서울·부산 강서구와 주소 모름이 섞인 응답 → 실행: 렌더 → 단언: 화면 카드·헤더 개수·나간 요청.
 */
describe('동명 구 · URL 의 시도로 다른 시도 숙소를 거른다 (F3 · AC-F1·F2·F4)', () => {
  function stay(externalId: string, address: string | null): StayItem {
    return {
      externalSource: 'LOCALDATA',
      externalId,
      name: `강서 숙소 ${externalId}`,
      lat: 37.55,
      lng: 126.85,
      region: '강서구',
      amenities: [],
      stayType: 'MOTEL',
      price: { amount: 60000, currency: 'KRW' },
      address,
    };
  }

  const SEOUL = stay('3150000-1', '서울특별시 강서구 공항대로 247');
  const BUSAN = stay('3360000-1', '부산광역시 강서구 녹산산단321로 24');
  const NO_ADDR = stay('unknown-1', null);
  const cardId = (one: StayItem) =>
    `stay-card-${one.externalSource}:${one.externalId}`;

  /** 나간 `/stays/search` 요청의 최종 URL(직렬화가 끝난 값 — msw 만 볼 수 있다). */
  let searchUrls: string[] = [];

  beforeEach(() => {
    searchUrls = [];
    // ★8 — onUnhandledRequest 'error' 라 두 경로 모두 건다(게스트라 saved-stays 는 안 나가도 안전망).
    server.use(
      http.get(`${BASE}/stays/search`, ({ request }) => {
        searchUrls.push(request.url);
        return HttpResponse.json({
          items: [SEOUL, BUSAN, NO_ADDR],
          degraded: false,
          filterZeroReasons: [],
        });
      }),
      http.get(`${BASE}/saved-stays`, () => HttpResponse.json([]))
    );
  });

  function renderPage(): void {
    const client = newTestQueryClient({ gcTime: 0 });
    render(
      <QueryClientProvider client={client}>
        <StaySearchPage />
      </QueryClientProvider>
    );
  }

  it('AC-F1·F2 · 서울 강서구(sido 서울특별시)면 부산 강서구가 빠지고 주소 모름은 남으며, 서버엔 이름만 간다', async () => {
    mockSearchParams = {
      region: '강서구',
      regionCode: '11500',
      sido: '서울특별시',
    };

    renderPage();
    await waitFor(() =>
      expect(screen.getByTestId(cardId(SEOUL))).toBeOnTheScreen()
    );

    expect(screen.queryByTestId(cardId(BUSAN))).toBeNull();
    expect(screen.getByTestId(cardId(NO_ADDR))).toBeOnTheScreen(); // fail-open(AC-F3)
    // 헤더 개수도 거른 뒤 개수다 — 문자열 = 완전 일치(★6), '12곳'·'3곳'이면 red.
    expect(screen.getByTestId('stay-search-header')).toHaveTextContent(
      '강서구 · 2곳'
    );
    // 서버로 가는 region 은 이름 그대로(시도를 붙이면 서버가 0건을 준다 — 브리프 §4-3).
    expect(searchUrls).toHaveLength(1);
    expect(new URL(searchUrls[0]).searchParams.get('region')).toBe('강서구');
  });

  it('AC-F4 · 코드·시도 없이 들어오면(위저드 둘러보기 등) 거르지 않아 현행과 같다', async () => {
    mockSearchParams = { region: '부산광역시' };

    renderPage();
    await waitFor(() =>
      expect(screen.getByTestId(cardId(SEOUL))).toBeOnTheScreen()
    );

    expect(screen.getByTestId(cardId(BUSAN))).toBeOnTheScreen();
    expect(screen.getByTestId(cardId(NO_ADDR))).toBeOnTheScreen();
    expect(screen.getByTestId('stay-search-header')).toHaveTextContent(
      '부산광역시 · 3곳'
    );
  });
});

/**
 * TRIP-1282 ②·③ — 연타 관통(QA A-02). 첫 탭이 같은 화면의 모습을 바꾸고(카드 재등장·시트 닫힘), 같은 자리에
 * 떨어진 둘째 탭이 새로 드러난 요소(숙소 카드·복제 탭바 '기록')를 누른다. 트리거·표적이 같은 페이지라 한 테스트에서
 * 이어 누른다.
 *
 * 준비→실행→단언: 시계를 멈춘다 → 트리거 누름 → 앵커(제 할 일) → 표적 누름 → 이동 0회 → 창 닫기 → 표적 누름 →
 * 정확한 인자로 1회(무회귀). 시계는 응답이 도착한 뒤에 멈춘다(그다음엔 기다릴 것이 없다).
 */
describe('연타 관통 — 한 페이지 안에서 드러난 요소', () => {
  const FROZEN_NOW = 1_790_000_000_000;

  const CHEAP: StayItem = {
    externalSource: 'NAVER',
    externalId: 'cheap',
    name: '게스트하우스 알뜰',
    lat: 35.1,
    lng: 129.1,
    region: '부산',
    amenities: [],
    stayType: 'GUESTHOUSE',
    price: { amount: 50000, currency: 'KRW' },
  };
  const LUX: StayItem = {
    externalSource: 'NAVER',
    externalId: 'lux',
    name: '오션 스위트',
    lat: 35.2,
    lng: 129.2,
    region: '부산',
    amenities: ['ocean'],
    stayType: 'HOTEL',
    price: { amount: 250000, currency: 'KRW' },
  };
  const KEY_LUX = `${LUX.externalSource}:${LUX.externalId}`;

  let clock: jest.SpyInstance | undefined;
  afterEach(() => clock?.mockRestore());

  beforeEach(() => {
    mockSearchParams = { region: '부산' };
    server.use(
      http.get(`${BASE}/stays/search`, () =>
        HttpResponse.json({
          items: [CHEAP, LUX],
          degraded: false,
          filterZeroReasons: [],
        })
      ),
      http.get(`${BASE}/saved-stays`, () => HttpResponse.json([]))
    );
  });

  async function renderSettled(): Promise<void> {
    const client = newTestQueryClient({ gcTime: 0 });
    render(
      <QueryClientProvider client={client}>
        <StaySearchPage />
      </QueryClientProvider>
    );
    await waitFor(() =>
      expect(screen.getByTestId(`stay-card-${KEY_LUX}`)).toBeOnTheScreen()
    );
  }

  /** push 중 숙소 상세로 가는 객체형 push 만 골라낸다. */
  function detailPushes(): unknown[] {
    return mockPush.mock.calls
      .map((call) => call[0])
      .filter(
        (arg) =>
          typeof arg === 'object' &&
          arg !== null &&
          (arg as { pathname?: string }).pathname === '/stays/[stayId]'
      );
  }

  it('② "필터 완화" 직후 창 안에서 다시 드러난 숙소 카드를 눌러도 상세로 안 가고, 창이 닫힌 뒤 한 번 누르면 그 숙소 상세로 정확히 1회 간다', async () => {
    await renderSettled();
    // 준비 — 가격대로 0곳을 만든다(가격 칩·옵션은 가드가 없어 창을 열지 않는다).
    fireEvent.press(screen.getByTestId('stay-search-filter-price'));
    fireEvent.press(screen.getByTestId('stay-price-option-100k-200k'));
    expect(screen.getByTestId('stay-search-empty')).toBeOnTheScreen();
    clock = jest.spyOn(Date, 'now').mockReturnValue(FROZEN_NOW);

    // 실행 ① — 첫 탭: 필터 완화.
    fireEvent.press(screen.getByTestId('stay-search-empty-filter'));
    // 앵커 — 첫 탭은 제 할 일을 했다(카드가 다시 보인다).
    expect(screen.getByTestId(`stay-card-${KEY_LUX}`)).toBeOnTheScreen();

    // 실행 ② — 같은 자리에 떨어진 둘째 탭이 드러난 카드를 누른다.
    fireEvent.press(screen.getByTestId(`stay-card-${KEY_LUX}`));

    expect(detailPushes()).toHaveLength(0);

    // 무회귀 — 창이 닫힌 뒤의 한 번은 그 카드의 상세로 간다.
    resetPressGuard();
    fireEvent.press(screen.getByTestId(`stay-card-${KEY_LUX}`));

    expect(detailPushes()).toHaveLength(1);
    expect(mockPush).toHaveBeenCalledWith({
      pathname: '/stays/[stayId]',
      params: { stayId: KEY_LUX, src: 'search' },
    });
  });

  it('③ 필터 시트 "적용" 직후 창 안에서 복제 탭바 "기록"을 눌러도 탭으로 안 가고, 창이 닫힌 뒤 한 번 누르면 기록 탭으로 정확히 1회 간다', async () => {
    await renderSettled();
    fireEvent.press(screen.getByTestId('stay-search-filter-more'));
    // 앵커 — 시트가 열렸다(처음부터 없어서 통과하는 부재 단언 방지).
    expect(screen.getByTestId('stay-filter-sheet')).toBeOnTheScreen();
    clock = jest.spyOn(Date, 'now').mockReturnValue(FROZEN_NOW);

    // 실행 ① — 첫 탭: 적용.
    fireEvent.press(screen.getByTestId('stay-filter-apply'));
    // 앵커 — 첫 탭은 제 할 일을 했다(조건을 싣고 시트를 내렸다).
    expect(mockSetParams).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('stay-filter-sheet')).toBeNull();

    // 실행 ② — 시트가 내려간 자리 아래의 복제 탭바 '기록'.
    fireEvent.press(screen.getByTestId('shell-tabbar-tab-records'));

    expect(mockDismissTo).not.toHaveBeenCalled();

    // 무회귀 — 창이 닫힌 뒤의 한 번.
    resetPressGuard();
    fireEvent.press(screen.getByTestId('shell-tabbar-tab-records'));

    expect(mockDismissTo.mock.calls).toEqual([['/records']]);
  });
});

// TRIP-1581 — 검색창 아래 인기 숙소 줄 + 「Trip.com에서 전체 숙소 보기」(항상). 목록 상태와 독립이다.
describe('인기 숙소 줄 · 전체 보기 (TRIP-1581)', () => {
  const CURATED: CuratedStay = {
    rank: 1,
    stayId: 'TRIPCOM:123',
    name: '해운대 오션 호텔',
    address: null,
    imageUrl: 'https://ak-d.tripcdn.com/images/a.jpg',
  };
  const LIST_ITEM: StayItem = {
    externalSource: 'NAVER',
    externalId: 's1',
    name: '해운대 그랜드 호텔',
    lat: 35.1587,
    lng: 129.1604,
    region: '해운대',
    amenities: [],
    stayType: 'HOTEL',
    price: null,
  };
  let curatedQueries: string[] = [];
  const mockOpenURL = Linking.openURL as jest.Mock;

  function serve(curated: CuratedStay[], listOk = true): void {
    server.use(
      http.get(`${BASE}/stays/search`, () =>
        listOk
          ? HttpResponse.json({
              items: [LIST_ITEM],
              degraded: false,
              filterZeroReasons: [],
            })
          : HttpResponse.json({ message: 'boom' }, { status: 500 })
      ),
      http.get(`${BASE}/stays/curated`, ({ request }) => {
        curatedQueries.push(new URL(request.url).search);
        return HttpResponse.json({ city: '부산', items: curated });
      }),
      http.get(`${BASE}/me/settings`, () =>
        HttpResponse.json({ affiliateNoticeDismissed: false })
      ),
      http.get(`${BASE}/saved-stays`, () => HttpResponse.json([]))
    );
  }

  beforeEach(() => {
    curatedQueries = [];
    mockOpenURL.mockClear();
    setAccessToken('valid-access');
  });

  function renderPage(): void {
    render(<StaySearchPage />, { wrapper: createGcZeroWrapper() });
  }

  it('URL 의 지역 코드로 인기 숙소를 묻고 줄을 그린다 · 전체 보기는 시트를 거쳐 지역 이름·코드로 연다', async () => {
    mockSearchParams = { region: '부산', regionCode: '26' };
    serve([CURATED]);
    renderPage();

    expect(
      await screen.findByTestId('curated-stay-card-123')
    ).toBeOnTheScreen();
    // TRIP-1603 — 부산(26)은 짧은 도시 이름을 알아 city 로 묻는다(운영 서버는 regionCode 를 못 받는다).
    expect(curatedQueries).toEqual([`?city=${encodeURIComponent('부산')}`]);
    expect(screen.getByText('인기 숙소')).toBeOnTheScreen();
    // 목록 카드도 그대로 온다(인기 숙소 줄과 독립).
    expect(await screen.findByTestId('stay-card-NAVER:s1')).toBeOnTheScreen();

    fireEvent.press(screen.getByTestId('curated-stay-browse-all'));
    await screen.findByTestId('stay-ota-sheet');
    // 시트는 목록(스크롤) 밖 화면 루트 형제다.
    expect(
      within(screen.getByTestId('stay-search-list')).queryByTestId(
        'stay-ota-sheet'
      )
    ).toBeNull();
    fireEvent.press(screen.getByTestId('stay-ota-confirm'));

    await waitFor(() =>
      expect(mockOpenURL).toHaveBeenCalledWith(
        `${BASE}/stays/browse/outbound?region=${encodeURIComponent('부산')}&regionCode=26&src=search`
      )
    );
  });

  it('인기 숙소가 비면 줄·제목은 없고 전체 보기만 남는다', async () => {
    mockSearchParams = { region: '부산', regionCode: '26' };
    serve([]);
    renderPage();

    await waitFor(() => expect(curatedQueries).toHaveLength(1));
    expect(await screen.findByTestId('stay-card-NAVER:s1')).toBeOnTheScreen();
    expect(screen.queryByTestId('stay-search-curated-row')).toBeNull();
    expect(screen.queryByText('인기 숙소')).toBeNull();
    expect(screen.getByTestId('curated-stay-browse-all')).toBeOnTheScreen();
  });

  it('지역 코드가 없으면 인기 숙소를 묻지 않고 전체 보기만, 목록 오류 얼굴도 그대로다', async () => {
    mockSearchParams = { region: '부산' };
    serve([CURATED], false);
    renderPage();

    expect(await screen.findByTestId('stay-search-error')).toBeOnTheScreen();
    expect(screen.getByTestId('curated-stay-browse-all')).toBeOnTheScreen();
    expect(curatedQueries).toHaveLength(0);
    expect(screen.queryByTestId('curated-stay-card-123')).toBeNull();
  });
});

// B안(2026-11-01) — 지운 StaySearchScreen.test.tsx(+ `.separator`)가 props 로 만들던 얼굴을 응답 모양으로 만든다.
// 옮기지 않은 것: 콜백·prop 미지정 무회귀(페이지가 늘 넘긴다) · 세퍼레이터 참조 동일성(구현 결합 — 판정 6).
describe('화면 얼굴 — 응답 모양마다 무엇을 그리나', () => {
  // 이름에 지역 글자가 없게 골라 "지역으로도 좁힌다"가 이름 일치로 공짜 통과하지 않게 한다.
  // 배열 순서(s3 → s1 → s2)는 이름·id·가격 어느 정렬과도 다르다(서버 순서 보존 BR-U1-15).
  const ITEMS: StayItem[] = [
    {
      externalSource: 'NAVER',
      externalId: 's3',
      name: '그랜드 호텔',
      lat: 35.1587,
      lng: 129.1604,
      region: '해운대',
      amenities: [],
      stayType: 'HOTEL',
      price: { amount: 30000, currency: 'KRW' },
    },
    {
      externalSource: 'NAVER',
      externalId: 's1',
      name: '시티 호텔',
      lat: 35.1577,
      lng: 129.0594,
      region: '서면',
      amenities: [],
      stayType: 'HOTEL',
      price: { amount: 10000, currency: 'KRW' },
    },
    {
      externalSource: 'NAVER',
      externalId: 's2',
      name: '오션뷰',
      lat: 35.1531,
      lng: 129.1186,
      region: '광안리',
      amenities: [],
      stayType: 'HOTEL',
      price: { amount: 20000, currency: 'KRW' },
    },
  ];

  type Reply =
    { items: StayItem[]; filterZeroReasons?: string[] } | 500 | 'hold';
  let reply: Reply = { items: ITEMS };
  let release: () => void = () => {};

  beforeEach(() => {
    mockSearchParams = { region: '부산' };
    reply = { items: ITEMS };
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      http.get(`${BASE}/stays/search`, async () => {
        if (reply === 500) {
          return HttpResponse.json(
            { error: { code: 'INTERNAL', message: 'x' } },
            { status: 500 }
          );
        }
        if (reply === 'hold') {
          await gate;
          return HttpResponse.json({
            items: ITEMS,
            degraded: false,
            filterZeroReasons: [],
          });
        }
        return HttpResponse.json({
          items: reply.items,
          degraded: false,
          filterZeroReasons: reply.filterZeroReasons ?? [],
        });
      }),
      http.get(`${BASE}/saved-stays`, () => HttpResponse.json([]))
    );
  });
  afterEach(() => release());

  const cardIds = () =>
    screen
      .queryAllByTestId(/^stay-card-(?!save-|photo-)/)
      .map((node) => String(node.props.testID));

  it('결과 얼굴 — 제목·건수·서버 순서·카드 지역·검색창 안내·FAB 이름을 그리고 옛 알약 FAB 은 없다', async () => {
    // 준비 + 실행
    render(<StaySearchPage />, { wrapper: createGcZeroWrapper() });
    await waitFor(() => expect(cardIds()).toHaveLength(3));

    // 단언
    expect(
      within(screen.getByTestId('stay-search-appbar')).getByText(
        '숙소 검색 결과'
      )
    ).toBeOnTheScreen();
    expect(screen.getByTestId('stay-search-header')).toHaveTextContent(
      '부산 · 3곳'
    );
    expect(cardIds()).toEqual([
      'stay-card-NAVER:s3',
      'stay-card-NAVER:s1',
      'stay-card-NAVER:s2',
    ]);
    ITEMS.forEach((item) => {
      expect(
        within(
          screen.getByTestId(
            `stay-card-${item.externalSource}:${item.externalId}`
          )
        ).getByText(item.region)
      ).toBeOnTheScreen();
    });
    expect(
      screen.getByPlaceholderText('지역·숙소 이름 검색')
    ).toBeOnTheScreen();
    expect(screen.getByRole('button', { name: '저장한 숙소' })).toHaveProp(
      'testID',
      'stay-search-fab-saved'
    );
    expect(screen.getByRole('button', { name: '숙소 등록' })).toHaveProp(
      'testID',
      'stay-search-fab-register'
    );
    expect(screen.queryByTestId('stay-search-fab')).toBeNull();
    expect(screen.queryByText(/여행 만들기/)).toBeNull();
  });

  it('지역 이름으로도 좁힌다 — 이름에 없는 지역 글자로 그 지역 숙소만 남는다 (TRIP-469)', async () => {
    // 준비
    render(<StaySearchPage />, { wrapper: createGcZeroWrapper() });
    await waitFor(() => expect(cardIds()).toHaveLength(3));

    // 실행
    fireEvent.changeText(screen.getByTestId('stay-search-name-input'), '서면');

    // 단언
    expect(cardIds()).toEqual(['stay-card-NAVER:s1']);
  });

  it('응답 전 로딩 얼굴의 머리글엔 건수가 없다', async () => {
    // 준비
    reply = 'hold';

    // 실행
    render(<StaySearchPage />, { wrapper: createGcZeroWrapper() });

    // 단언
    expect(await screen.findByTestId('stay-search-loading')).toBeOnTheScreen();
    expect(screen.getByTestId('stay-search-header')).toHaveTextContent('부산');
    expect(cardIds()).toEqual([]);

    release();
    await waitFor(() => expect(cardIds()).toHaveLength(3));
  });

  it('오류 얼굴 — 머리글 건수 없음 · 안내 제목 · [숙소 직접 등록]은 등록 화면으로 간다', async () => {
    // 준비
    reply = 500;
    render(<StaySearchPage />, { wrapper: createGcZeroWrapper() });
    const face = await screen.findByTestId('stay-search-error');

    // 단언 ①
    expect(screen.getByTestId('stay-search-header')).toHaveTextContent('부산');
    expect(
      within(face).getByText('지금 숙소 정보를 불러올 수 없어요')
    ).toBeOnTheScreen();

    // 실행
    fireEvent.press(screen.getByTestId('stay-search-error-register'));

    // 단언 ②
    expect(mockPush).toHaveBeenCalledWith('/stays/register');
  });

  it('0곳(원인 없음) — 점선 안내 제목 · 필터가 없으니 [필터 완화] 잠김 · 등록 유도 카드는 등록 화면으로 간다', async () => {
    // 준비
    reply = { items: [] };
    render(<StaySearchPage />, { wrapper: createGcZeroWrapper() });
    const empty = await screen.findByTestId('stay-search-empty');

    // 단언 ①
    expect(
      within(empty).getByText('조건에 맞는 숙소가 없어요')
    ).toBeOnTheScreen();
    expect(screen.getByTestId('stay-search-empty-filter')).toBeDisabled();
    expect(screen.getByTestId('stay-search-empty-region')).not.toBeDisabled();

    // 실행
    fireEvent.press(screen.getByTestId('stay-search-register'));

    // 단언 ②
    expect(mockPush).toHaveBeenCalledWith('/stays/register');
  });

  it('필터 0건 — 원인 코드를 사람 말 필터명으로 바꿔 곡선 따옴표로 말한다 (TRIP-416)', async () => {
    // 준비
    mockSearchParams = { region: '부산', amenity: '오션뷰' };
    reply = { items: [], filterZeroReasons: ['amenity:오션뷰'] };

    // 실행
    render(<StaySearchPage />, { wrapper: createGcZeroWrapper() });
    const face = await screen.findByTestId('stay-search-filterzero');

    // 단언
    expect(
      within(face).getByText('\u2018오션뷰\u2019 필터가 0건을 만들었어요')
    ).toBeOnTheScreen();
    expect(
      within(face).getByText('\u2018오션뷰\u2019 필터 해제')
    ).toBeOnTheScreen();
  });
});

/**
 * TRIP-1754 · 저장 숙소 조회가 **실패했는데 하트가 "안 담김"으로 보이는** 문제(INV-4) — 실제 500 응답으로 잰다.
 *
 *  - **SS1** `GET /saved-stays` 500 → 검색 결과 카드가 뜬 뒤 토스트(문구·오류 아이콘) · 하트가 눌린다(비활성 아님).
 *  - **SS2** 성공이면 토스트 없음. **SS3** 게스트는 조회가 0건이라 토스트 없음.
 */
describe('TRIP-1754 · 저장 숙소 조회 실패 — 토스트 · 하트', () => {
  const TOAST = 'saved-list-load-error';
  const TOAST_TEXT = '저장 목록을 불러오지 못했어요';
  const ITEM: StayItem = {
    externalSource: 'NAVER',
    externalId: 's1',
    name: '해운대 그랜드 호텔',
    lat: 35.1587,
    lng: 129.1604,
    region: '해운대',
    amenities: [],
    stayType: 'HOTEL',
    price: { amount: 30000, currency: 'KRW' },
  };
  const KEY = `${ITEM.externalSource}:${ITEM.externalId}`;
  const hitLog = createHitLog(server);
  beforeAll(() => hitLog.attach());
  beforeEach(() => {
    hitLog.reset();
    mockSearchParams = { region: '부산' };
    server.use(
      http.get(`${BASE}/stays/search`, () =>
        HttpResponse.json({
          items: [ITEM],
          degraded: false,
          filterZeroReasons: [],
        })
      ),
      http.get(`${BASE}/saved-stays`, () => HttpResponse.json([]))
    );
  });

  async function renderWithToast() {
    render(
      <WithToastHost>
        <StaySearchPage />
      </WithToastHost>,
      { wrapper: createGcZeroWrapper() }
    );
    await screen.findByTestId(`stay-card-save-${KEY}`);
  }
  function failSavedList(): void {
    server.use(
      http.get(`${BASE}/saved-stays`, () =>
        HttpResponse.json(
          { error: { code: 'INTERNAL', message: '서버 오류' } },
          { status: 500 }
        )
      )
    );
  }

  it('SS1 저장 숙소 500 → 토스트 1개 · 하트는 눌린다(비활성 아님)', async () => {
    // 준비
    setAccessToken('valid-access');
    failSavedList();

    // 실행
    await renderWithToast();
    const toast = await screen.findByTestId(TOAST);

    // 단언
    expect(within(toast).getByText(TOAST_TEXT)).toBeOnTheScreen();
    expect(screen.getByTestId(`${TOAST}-error-icon`)).toBeOnTheScreen();
    expect(screen.getByTestId(`stay-card-save-${KEY}`)).not.toBeDisabled();
  });

  it('SS2 저장 숙소가 성공이면 토스트가 없다', async () => {
    // 준비
    setAccessToken('valid-access');

    // 실행
    await renderWithToast();
    await waitFor(() =>
      expect(hitLog.count('GET /api/v1/saved-stays')).toBeGreaterThanOrEqual(1)
    );
    await new Promise((resolve) => setTimeout(resolve, 100));

    // 단언 — (앞 테스트의 토스트가 샌 거라면 여기서 red 로 드러난다: 파일 최상위 afterEach 가 비운다.)
    expect(screen.queryByTestId(TOAST)).toBeNull();
  });

  it('SS3 게스트는 저장 숙소를 안 부르니 서버가 500 이어도 토스트가 없다', async () => {
    // 준비 — 토큰 없음(beforeEach 가 비운다).
    failSavedList();

    // 실행
    await renderWithToast();
    await new Promise((resolve) => setTimeout(resolve, 100));

    // 단언 — 긍정 짝: 검색 결과는 정상으로 떴고(renderWithToast 가 카드를 기다린다), 저장 목록 요청은 0건.
    expect(hitLog.count('GET /api/v1/saved-stays')).toBe(0);
    expect(screen.queryByTestId(TOAST)).toBeNull();
  });

  // 5-b 후 심판 보강(03b W1·W2) — SS1~SS3 는 "새 마운트 + 첫 응답이 곧바로 500"이라 훅의 두 표식(`loadFailed` 모름 ·
  // `loadFailureConfirmed` 확정)이 같은 값이다. 둘이 갈리는 구간(실패 캐시 위 재마운트의 응답 대기)과 effect 의존 배열(1회)은 아래가 문다.
  it('SS4 실패 캐시 위에 다시 열면 — 재조회 중엔 토스트 없음 · 실패로 굳으면 1회 · 그 뒤 재조회엔 다시 안 뜬다', async () => {
    // 준비 — 저장 숙소 응답 큐: ① 500 ② 문 뒤에서 500 ③ 500. 캐시가 남는 클라이언트로 두 번 그린다.
    setAccessToken('valid-access');
    const gate = createGate();
    const replies: ('500' | 'hold500')[] = ['500', 'hold500', '500'];
    server.use(
      http.get(`${BASE}/saved-stays`, async () => {
        if (replies.shift() === 'hold500') await gate.opened;
        return HttpResponse.json(
          { error: { code: 'INTERNAL', message: '서버 오류' } },
          { status: 500 }
        );
      })
    );
    const client = newTestQueryClient();
    const mount = () =>
      render(
        <WithToastHost>
          <StaySearchPage />
        </WithToastHost>,
        { wrapper: createWrapper(client) }
      );
    const savedGets = () => hitLog.count('GET /api/v1/saved-stays');
    const pause = () =>
      act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
      });

    try {
      // 실행 ① — 첫 마운트: 실패 → 토스트. 닫고(캐시는 남는다) 토스트를 비운다.
      const first = mount();
      await screen.findByTestId(TOAST);
      first.unmount();
      resetToast();

      // 실행 ② — 다시 열기: 재조회가 문 앞에서 멈춘다.
      mount();
      await screen.findByTestId(`stay-card-save-${KEY}`);
      await waitFor(() => expect(savedGets()).toBe(2));
      await pause();

      // 단언 ② — 아직 응답 전이라 "확정 실패"가 아니다 → 옛 실패만 보고 토스트를 쏘지 않는다.
      expect(screen.queryByTestId(TOAST)).toBeNull();

      // 실행 ③ — 문을 열면 두 번째 응답도 500 → 이번 마운트에서 실패가 굳는다.
      gate.release();

      // 단언 ③ — 그때 1회.
      expect(
        within(await screen.findByTestId(TOAST)).getByText(TOAST_TEXT)
      ).toBeOnTheScreen();

      // 실행 ④ — 슬롯을 비우고 같은 목록을 다시 받는다(세 번째 500). 화면은 다시 그려진다.
      resetToast();
      await act(async () => {
        await client.invalidateQueries({
          queryKey: getGetSavedStaysQueryKey(),
        });
      });
      await waitFor(() => expect(savedGets()).toBe(3));
      await pause();

      // 단언 ④ — 재조회가 정말 나갔는데도(앵커) 같은 화면에선 또 쏘지 않는다.
      expect(screen.queryByTestId(TOAST)).toBeNull();
    } finally {
      gate.release();
    }
  });
});
