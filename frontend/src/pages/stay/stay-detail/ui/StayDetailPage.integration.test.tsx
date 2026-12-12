import type { ReactNode } from 'react';
import * as Linking from 'expo-linking';
import { Share } from 'react-native';
import { http, HttpResponse } from 'msw';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react-native';
import { BASE } from '@/test-support/apiBase';
import {
  createGcZeroWrapper,
  createWrapper,
  newTestQueryClient,
} from '@/test-support/queryRender';
import { createGate } from '@/test-support/mswHookHarness';

import { server } from '@/mocks/server';
import { clearAccessToken, setAccessToken } from '@/shared/api/tokenManager';
import type { StayDetail } from '@/shared/api/index.schemas';
import {
  getGetMeSettingsQueryKey,
  getGetSavedStaysQueryKey,
} from '@/shared/api/index.hooks';
import { formatPrice } from '@/entities/stay';
import { stayCoverFor } from '@/test-support/placeCoverFixtures';
import { StayDetailPage } from './StayDetailPage';
import { routerSpies } from '@/test-support/expoRouterMock';
import { resetToast, WithToastHost } from '@/test-support/toastHarness';

/**
 * TRIP-457 AC-2·8·9·10·11 (배선) — e03 상세 페이지가 params 데이터·제휴 시트·이동·저장에
 * 실제로 이어진다는 증거. 화면·시트는 라우터·훅·Linking 을 모르므로(FSD 경계), params 파싱·
 * 저장 요청·아웃바운드 이동·로그인 유도는 이 배선 층에서만 확인된다.
 *
 * 무엇을 보장하나:
 *  - D1~D11 (TRIP-940) 데이터는 **서버 조회 `GET /stays/{stayId}` 하나**에서 온다(01b D0 — 구 I1~I3b 의
 *    "손에 든 `item` JSON param" 계약을 뒤집어 재작성). 응답 전 로딩·404 notFound·400 invalid·
 *    네트워크 error 는 서로 다른 얼굴이고(INV-4), 404·400 은 자동 재시도 없이 바로 뜬다(AC-13).
 *    `item` param 이 와도 읽지 않는다. 전화 줄은 `tel:` 을 연다(AC-3).
 *  - 그 밖의 I·G·F 는 모두 **조회가 끝난 뒤**(`await ready()`) 누른다 — 로딩 얼굴엔 버튼이 없다(AC-4).
 *  - I4 (AC-8 · TRIP-781 AC-1) `stay-detail-book` → 제휴 고지 시트(l07 본문 정확 문구) 마운트.
 *  - I5 (AC-9 · TRIP-1167) 시트 [이동] → 서버 아웃바운드 `{BASE}/stays/{stayId}/outbound` 로 Linking.openURL.
 *  - R1 (TRIP-1041 AC-1) "일정에 추가" 버튼·담기 안내는 없다(QA #011 사용자 결정 — 구 I6·I7 폐기).
 *  - R2 (TRIP-1041 AC-4) 로그인 하트 담기 = POST 1회 + 찬 하트(무회귀).
 *  - R3 (TRIP-1041 AC-3 · 맹점 4) 같은 순간 두 번 누른 하트 = POST 1회, 첫 요청이 끝날 때까지 하트 잠김.
 *  - I8 (AC-11) 게스트 하트 → 요청 0 + /(auth)/login push.
 *  - I9~I12 (TRIP-781 AC-7·8) 이동 실패 → error 얼굴·재시도.
 *  - I13~I24 (TRIP-781 AC-9~11 → TRIP-778 AC-10 재작성) "다시 보지 않기"의 저장처가 기기(SecureStore)에서
 *    **서버 `/me/settings.affiliateNoticeDismissed`** 로 바뀌었다(BR-U6-33 계정 단위, 01b 사용자 결정).
 *    읽기 = 로그인일 때 GET, 저장 = 체크 후 [이동]에서 PATCH `{affiliateNoticeDismissed:true}` 한 필드.
 *    응답 전·실패면 고지 쪽으로 쓰러진다(시트를 띄운다). 결론(생략·재진입 유지·재누름)은 781 그대로다.
 *  - G1 (TRIP-778 D9) 게스트는 서버 설정을 조회하지 않고, 시트에 "다시 보지 않기"가 없다(저장할 곳 없는 약속 금지).
 *  - G2 (TRIP-778 D9 · 5-b 경고-1) 캐시에 이전 계정의 `dismissed:true`가 남은 게스트도 시트를 본다.
 *  - F1 (TRIP-778 · 781 "실패 = 고지 쪽" · 5-b 경고-2) 저장·재조회가 모두 실패하면 다시 누를 때 시트가 뜬다.
 *  - F2 (TRIP-778 · 5-b 재리뷰 경고-R1) 첫 GET 부터 실패해 이전 값이 없어도 같다.
 *
 * 인프라: `StaySearchPage.save.integration.test.tsx` 의 msw·tokenManager·expo-router 목을 복제
 * (리포 관례 — 공용화 안 함). expo-linking 은 nextNav.test 패턴으로 목.
 */

jest.mock('@/shared/storage', () => ({
  saveTokens: jest.fn().mockResolvedValue(undefined),
  getTokens: jest.fn().mockResolvedValue({
    accessToken: 'old-access',
    refreshToken: 'old-refresh',
  }),
  clearTokens: jest.fn().mockResolvedValue(undefined),
  hasStoredToken: jest.fn().mockResolvedValue(true),
}));

// 호이스팅 예외 — 이름이 mock 으로 시작해야 한다(기존 통합테스트 관례).
let mockSearchParams: { stayId?: string; item?: string; src?: string } = {};
const { push: mockPush, back: mockBack } = routerSpies;

jest.mock('expo-router', () =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('@/test-support/expoRouterMock').createExpoRouterMock({
    useRouter: ['push', 'replace', 'back', 'canGoBack'],
    router: ['push', 'replace', 'back'],
    params: () => ({ ...mockSearchParams }),
  })
);

jest.mock('expo-linking', () => ({
  openURL: jest.fn().mockResolvedValue(true),
  canOpenURL: jest.fn().mockResolvedValue(true),
}));

// TRIP-1019 #018 — 이동 방식 판정(`stayOutboundMode`)의 목 자리. 기본(undefined)은 **실제 함수**를 부른다 —
// TRIP-1167 부터 이동은 서버 아웃바운드(제휴)라 실제 함수도 'affiliate' 다(W1). "다시 보지 않기"·제휴 고지는
// 제휴 모드에서만 있는 경로라(BR-U1-30 · BR-U6-33), 그 경로를 지키는 기존 심판(G1·G2·F1·I13~I24)은
// describe 마다 `inAffiliateMode()`로 이 값을 'affiliate' 로 못박아 둔다(실제 함수가 바뀌어도 심판 유지). 함수 이름·
// 인자 없음은 02a 계약이다 — 이름을 바꾸면 이 목이 안 물려 affiliate 심판이 red 가 된다.
let mockOutboundMode: 'affiliate' | 'webSearch' | undefined;

jest.mock('@/features/stay-outbound/model/stayOutbound', () => {
  const actual = jest.requireActual<
    typeof import('@/features/stay-outbound/model/stayOutbound')
  >('@/features/stay-outbound/model/stayOutbound');
  return {
    ...actual,
    stayOutboundMode: () => mockOutboundMode ?? actual.stayOutboundMode(),
  };
});

/** 이 describe 의 테스트를 제휴 딥링크 모드로 돌린다(위 목 자리 설명). */
function inAffiliateMode(): void {
  beforeEach(() => {
    mockOutboundMode = 'affiliate';
  });
}

const mockOpenURL = Linking.openURL as jest.Mock;

// [이동]이 여는 서버 아웃바운드(TRIP-1167) — stayId `NAVER:s1` 의 `:` 는 `%3A` 로 인코딩된다.
const OUTBOUND_URL = `${BASE}/stays/NAVER%3As1/outbound`;

const OLD_BR_U1_30 =
  '예약 · 결제는 외부 OTA에서 진행되며, TripPilot은 제휴(어필리에이트) 수수료를 받을 수 있어요.';
// l07 본문(가운뎃점 U+00B7) — 시트 단위 테스트와 같은 리터럴. 둘 중 하나만 바꾸면 통합에서만 red.
const BODY =
  '외부 OTA 사이트로 이동하며, 실제 예약·결제는 해당 사이트에서 진행됩니다.';
const ERROR_TITLE = '링크를 열 수 없습니다';

// openapi `StayDetail` 계약 모양(필수 9 + 선택 4). 진입 카드가 들고 있던 값이 아니라 **서버 응답**이다.
const DETAIL: StayDetail = {
  stayId: 'NAVER:s1',
  externalSource: 'NAVER',
  externalId: 's1',
  name: '해운대 오션 호텔',
  lat: 35.1587,
  lng: 129.1604,
  region: '해운대',
  amenities: ['ocean', 'wifi'],
  stayType: 'HOTEL',
  price: { amount: 145000, currency: 'KRW' },
  address: '부산 해운대구 우동 1411-1',
  phone: '051-749-7000',
  rooms: 120,
};
const KEY_A = `${DETAIL.externalSource}:${DETAIL.externalId}`;
/** 상세 조회 요청 한 건의 관측 문자열(`request:start` 의 method + pathname, 02a §5 실측). */
const DETAIL_GET = `GET /api/v1/stays/${KEY_A}`;

/** 유효 진입 params — 진입 4곳이 넘기는 형태(TRIP-940: stayId 하나). */
function validParams(): { stayId?: string; item?: string } {
  return { stayId: KEY_A };
}

let observedHits: string[] = [];

function hitCount(needle: string): number {
  return observedHits.filter((hit) => hit === needle).length;
}

/** `/stays/…` 상세 조회 GET 전부 — 빈 stayId 로 `/stays/` 가 나가도 여기서 센다(AC-8). */
function detailGets(): number {
  return observedHits.filter((hit) => hit.startsWith('GET /api/v1/stays/'))
    .length;
}

// TRIP-778 — 서버 쪽 "다시 보지 않기" 상태. PATCH 가 바꾸고 GET 이 읽는다(상태형 핸들러 — 재진입 왕복 I21).
const SETTINGS_GET = 'GET /api/v1/me/settings';
let serverDismissed = false;
/** 나간 PATCH /me/settings 의 와이어 본문(직렬화 후 파싱) — 순서대로. */
let patchBodies: unknown[] = [];
/** 끝난 요청(`METHOD /path`) — 응답이 도착했는지 기다리는 데 쓴다(02a ★9). */
let endedHits: string[] = [];

/** GET /me/settings 를 서버 상태로 답하고, PATCH 는 본문을 적어 두고 준 필드만 바꾼다. */
function installSettingsServer(): void {
  server.use(
    http.get(`${BASE}/me/settings`, () =>
      HttpResponse.json({ affiliateNoticeDismissed: serverDismissed })
    ),
    http.patch(`${BASE}/me/settings`, async ({ request }) => {
      const body = (await request.json()) as {
        affiliateNoticeDismissed?: boolean | null;
      };
      patchBodies.push(body);
      if (typeof body.affiliateNoticeDismissed === 'boolean') {
        serverDismissed = body.affiliateNoticeDismissed;
      }
      return HttpResponse.json({ affiliateNoticeDismissed: serverDismissed });
    })
  );
}

/** 로그인 사용자 + 서버 저장값. */
function signInWithDismissed(dismissed: boolean): void {
  setAccessToken('valid-access');
  serverDismissed = dismissed;
  installSettingsServer();
}

beforeAll(() => {
  server.listen({ onUnhandledRequest: 'error' });
  server.events.on('request:start', ({ request }) => {
    observedHits.push(`${request.method} ${new URL(request.url).pathname}`);
  });
  server.events.on('request:end', ({ request }) => {
    endedHits.push(`${request.method} ${new URL(request.url).pathname}`);
  });
});

beforeEach(() => {
  observedHits = [];
  mockOutboundMode = undefined;
  mockSearchParams = validParams();
  mockPush.mockClear();
  mockBack.mockClear();
  mockOpenURL.mockClear();
  mockOpenURL.mockResolvedValue(true);
  serverDismissed = false;
  patchBodies = [];
  endedHits = [];
  clearAccessToken();
  // GET /saved-stays 는 항상 등록(게스트에서 잘못 나가도 throw 아니라 hitCount 로 잡히게).
  // GET /stays/:stayId 도 기본 200(DETAIL) — onUnhandledRequest:'error' 라 핸들러가 없으면 AC 가
  // 아니라 준비 단계에서 무너진다(브리프 맹점 ①-a). 개별 테스트가 server.use 로 덮어쓴다.
  server.use(
    http.get(`${BASE}/saved-stays`, () => HttpResponse.json([])),
    http.get(`${BASE}/stays/:stayId`, () => HttpResponse.json(DETAIL))
  );
});

afterEach(() => server.resetHandlers());
// TRIP-1754 — 토스트 슬롯은 모듈 싱글턴이라 앞 테스트의 토스트가 샌다. 파일 최상위에서 비운다(describe 안이면 샌다).
afterEach(resetToast);
afterAll(() => server.close());

/** 조회가 끝나 ready 얼굴(`stay-detail-root`)이 뜰 때까지 기다린다 — 버튼은 그 뒤에만 있다(AC-4). */
function ready() {
  return screen.findByTestId('stay-detail-root');
}

/** 시작한 요청이 모두 끝나고 결과가 화면에 반영될 때까지 흘린다(02a ★5). */
async function settleAll(): Promise<void> {
  await waitFor(() => expect(endedHits).toHaveLength(observedHits.length));
  await act(async () => {});
}

/** 상세 조회를 멈춰 두고, 테스트가 `release()`를 부를 때 `body`로 답한다(로딩 얼굴 관찰용). */
function holdDetail(body: StayDetail = DETAIL): () => void {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  server.use(
    http.get(`${BASE}/stays/:stayId`, async () => {
      await gate;
      return HttpResponse.json(body);
    })
  );
  return () => release();
}

/** 상세 조회가 오류 봉투(`ErrorResponse`)로 답한다 — 404 = 없음, 400 = 형식 오류(openapi). */
function answerDetailWith(status: 400 | 404 | 500): void {
  const code =
    status === 404
      ? 'NOT_FOUND'
      : status === 400
        ? 'VALIDATION_ERROR'
        : 'INTERNAL';
  server.use(
    http.get(`${BASE}/stays/:stayId`, () =>
      HttpResponse.json({ error: { code, message: 'x' } }, { status })
    )
  );
}

describe('D1·D2 · 데이터는 서버 조회 GET /stays/{stayId} 하나에서 (TRIP-940 AC-1 · AC-10 · D0)', () => {
  it('D1 · stayId param 으로 GET /stays/{stayId} 를 정확히 1회 부르고, 응답 값으로 그린다', async () => {
    // 준비: beforeEach — params { stayId: 'NAVER:s1' } · 서버는 DETAIL 로 답한다.
    // 실행
    render(<StayDetailPage />, { wrapper: createGcZeroWrapper() });
    await ready();
    await settleAll();

    // 단언: 요청 — 합성 식별자 그대로 경로에 실려 딱 한 번(다른 /stays/… 조회 없음).
    expect(hitCount(DETAIL_GET)).toBe(1);
    expect(detailGets()).toBe(1);
    // 단언: 화면 — 응답 필드가 각 자리에 그려진다.
    expect(screen.getByText(DETAIL.name)).toBeOnTheScreen();
    const priceRow = screen.getByTestId('stay-detail-price-row');
    expect(
      within(priceRow).getByText(formatPrice(DETAIL.price).slice(0, -1))
    ).toBeOnTheScreen();
    expect(within(priceRow).getByText(DETAIL.region)).toBeOnTheScreen();
    expect(screen.getByTestId('stay-detail-amenity-ocean')).toBeOnTheScreen();
    expect(screen.getByTestId('stay-detail-address')).toHaveTextContent(
      /부산 해운대구 우동 1411-1/
    );
    expect(screen.getByTestId('stay-detail-phone')).toHaveTextContent(
      /051-749-7000/
    );
    expect(screen.getByTestId('stay-detail-rooms')).toHaveTextContent(/120실/);
    // TRIP-1588 — 큰 사진 칸 = 응답의 stayKey(목록 카드와 같은 키)로 고른 숙소 그림.
    expect(screen.getByTestId('stay-detail-hero').props.source).toEqual([
      stayCoverFor('NAVER:s1'),
    ]);
  });

  it('D2 · item param 이 함께 와도 읽지 않는다 — 로딩 중에도, 응답 뒤에도 카드 이름이 안 보인다', async () => {
    // 준비: 옛 진입처럼 item(JSON)을 실어 보내되 이름을 서버 값과 다르게 둔다(출처 판별용).
    const CARD_NAME = '목록 카드에 있던 이름';
    mockSearchParams = {
      stayId: KEY_A,
      item: JSON.stringify({ ...DETAIL, name: CARD_NAME }),
    };
    const release = holdDetail();

    // 실행 ①: 응답 전.
    render(<StayDetailPage />, { wrapper: createGcZeroWrapper() });

    // 단언 ①: 로딩 얼굴이고, 목록 값을 placeholder 로 그리지 않는다(사용자 확정 D0).
    expect(await screen.findByTestId('stay-detail-loading')).toBeOnTheScreen();
    expect(screen.queryByText(CARD_NAME)).toBeNull();

    // 실행 ②: 응답 도착.
    release();
    await ready();

    // 단언 ②: 서버 이름만 보인다.
    expect(screen.getByText(DETAIL.name)).toBeOnTheScreen();
    expect(screen.queryByText(CARD_NAME)).toBeNull();
  });
});

describe('D3 · 로딩 얼굴 (TRIP-940 AC-4 · AC-11)', () => {
  it('응답 전에는 로딩 얼굴과 뒤로 버튼만 있고, 하트·예약 버튼이 없다', async () => {
    // 준비: 응답을 멈춰 둔다.
    const release = holdDetail();

    // 실행
    render(<StayDetailPage />, { wrapper: createGcZeroWrapper() });

    // 단언: 로딩 얼굴 + 그 안의 뒤로 버튼.
    const face = await screen.findByTestId('stay-detail-loading');
    expect(within(face).getByTestId('stay-detail-back')).toBeOnTheScreen();
    // 단언: 조회가 끝나기 전엔 저장·예약이 일어날 수 없다(버튼 부재).
    expect(screen.queryByTestId('stay-detail-save')).toBeNull();
    expect(screen.queryByTestId('stay-detail-book')).toBeNull();

    // 정리: 멈춘 요청을 풀어 준다.
    release();
    await ready();
  });
});

describe('D4·D5 · 404 와 400 은 다른 얼굴이다 (TRIP-940 AC-5 · AC-6 · INV-4)', () => {
  it('D4 · 404 → notFound 얼굴, 재시도 버튼 없음', async () => {
    answerDetailWith(404);

    render(<StayDetailPage />, { wrapper: createGcZeroWrapper() });

    expect(await screen.findByTestId('stay-detail-notfound')).toBeOnTheScreen();
    // 앵커: 얼굴의 근거가 실제 조회 404 다(조회 없이 notFound 를 그리던 구 동작 차단).
    expect(hitCount(DETAIL_GET)).toBe(1);
    expect(screen.queryByTestId('stay-detail-invalid')).toBeNull();
    expect(screen.queryByTestId('stay-detail-error')).toBeNull();
    expect(screen.queryByTestId('stay-detail-retry')).toBeNull();
  });

  it('D5 · 400 → invalid 얼굴(notFound 가 아니다), 재시도 버튼 없음', async () => {
    answerDetailWith(400);

    render(<StayDetailPage />, { wrapper: createGcZeroWrapper() });

    expect(await screen.findByTestId('stay-detail-invalid')).toBeOnTheScreen();
    expect(screen.queryByTestId('stay-detail-notfound')).toBeNull();
    expect(screen.queryByTestId('stay-detail-error')).toBeNull();
    expect(screen.queryByTestId('stay-detail-retry')).toBeNull();
  });
});

describe('D6 · 네트워크 오류 → 다시 시도 → 정상 (TRIP-940 AC-7 · INV-4)', () => {
  it.each<[string, () => Response]>([
    [
      '5xx',
      () =>
        HttpResponse.json(
          { error: { code: 'INTERNAL', message: 'x' } },
          { status: 500 }
        ),
    ],
    ['응답 없음(네트워크 끊김)', () => HttpResponse.error()],
  ])(
    '%s 이면 error 얼굴과 "다시 시도"가 뜨고, 누르면 재조회해 정상 얼굴로 바뀐다',
    async (_label, fail) => {
      // 준비: 첫 조회만 실패, 두 번째는 200.
      let calls = 0;
      server.use(
        http.get(`${BASE}/stays/:stayId`, () => {
          calls += 1;
          return calls === 1 ? fail() : HttpResponse.json(DETAIL);
        })
      );
      render(<StayDetailPage />, { wrapper: createGcZeroWrapper() });
      const face = await screen.findByTestId('stay-detail-error');
      // 404·400 얼굴로 오접지 않는다(isNotFound 는 네트워크 오류를 false 로 판정).
      expect(screen.queryByTestId('stay-detail-notfound')).toBeNull();
      expect(screen.queryByTestId('stay-detail-invalid')).toBeNull();

      // 실행
      fireEvent.press(within(face).getByTestId('stay-detail-retry'));

      // 단언: 재조회(2회째)가 나가고, 정상 얼굴로 바뀐다.
      await ready();
      expect(screen.getByText(DETAIL.name)).toBeOnTheScreen();
      expect(screen.queryByTestId('stay-detail-error')).toBeNull();
      expect(hitCount(DETAIL_GET)).toBe(2);
    }
  );
});

describe('D7 · stayId 가 없거나 비면 요청 0 · invalid 얼굴 (TRIP-940 AC-8)', () => {
  it.each<[string, { stayId?: string }]>([
    ['param 없음', {}],
    ['빈 문자열', { stayId: '' }],
  ])(
    '%s → /stays/… 조회를 보내지 않고 invalid 얼굴을 그린다',
    async (_label, params) => {
      // 준비: 생성 훅의 enabled 는 null/undefined 만 거른다 — '' 는 `/stays/` 로 새어 나간다(맹점 ①-c).
      mockSearchParams = params;

      // 실행
      render(<StayDetailPage />, { wrapper: createGcZeroWrapper() });

      // 단언: 끝나지 않는 로딩이 아니라 invalid 얼굴(INV-4).
      expect(
        await screen.findByTestId('stay-detail-invalid')
      ).toBeOnTheScreen();
      await act(async () => {});
      await act(async () => {});
      // 단언: 상세 조회는 한 건도 나가지 않았다(onUnhandledRequest 는 로그만 하므로 직접 센다).
      expect(detailGets()).toBe(0);
    }
  );
});

describe('D8 · 비정상 얼굴의 뒤로 = router.back (TRIP-940 AC-9)', () => {
  it('404 얼굴의 뒤로 버튼을 누르면 router.back() 이 한 번 불린다', async () => {
    answerDetailWith(404);
    render(<StayDetailPage />, { wrapper: createGcZeroWrapper() });
    const face = await screen.findByTestId('stay-detail-notfound');

    fireEvent.press(within(face).getByTestId('stay-detail-back'));

    expect(mockBack).toHaveBeenCalledTimes(1);
  });
});

describe('D9 · 404·400 은 자동 재시도 없이 바로 (TRIP-940 AC-13 · 맹점 ①-b)', () => {
  // 운영 QueryClient(`src/app/entrypoint/AppProviders.tsx`)는 기본 재시도 3회다. 테스트 공용 wrapper 는 retry:false 라
  // 이 차이를 못 본다 → 여기서만 **재시도가 켜진** 클라이언트로 돌린다(지연 0 — 켜져 있으면 즉시 4회).
  function retryingWrapper() {
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: 3, retryDelay: 0, gcTime: 0 },
        mutations: { gcTime: 0 },
      },
    });
    return function Wrapper({ children }: { children: ReactNode }) {
      return (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      );
    };
  }

  it.each([
    [404, 'stay-detail-notfound'],
    [400, 'stay-detail-invalid'],
  ] as const)(
    '%s → 재시도가 켜진 클라이언트에서도 조회는 1회뿐이고 %s 얼굴이 뜬다',
    async (status, face) => {
      answerDetailWith(status);

      render(<StayDetailPage />, { wrapper: retryingWrapper() });

      expect(await screen.findByTestId(face)).toBeOnTheScreen();
      await settleAll();
      expect(hitCount(DETAIL_GET)).toBe(1);
    }
  );
});

describe('D10 · 전화 줄 → tel: (TRIP-940 AC-3 · Q5)', () => {
  it('전화 줄을 누르면 tel:{phone} 을 그대로 연다', async () => {
    render(<StayDetailPage />, { wrapper: createGcZeroWrapper() });
    await ready();

    fireEvent.press(screen.getByTestId('stay-detail-phone'));

    await waitFor(() =>
      expect(mockOpenURL).toHaveBeenCalledWith('tel:051-749-7000')
    );
    expect(mockOpenURL).toHaveBeenCalledTimes(1);
  });

  it('tel: 열기가 실패해도(전화 앱 없음) 화면은 그대로 남는다', async () => {
    mockOpenURL.mockRejectedValueOnce(new Error('no phone app'));
    render(<StayDetailPage />, { wrapper: createGcZeroWrapper() });
    await ready();

    fireEvent.press(screen.getByTestId('stay-detail-phone'));
    await waitFor(() => expect(mockOpenURL).toHaveBeenCalledTimes(1));
    await act(async () => {});

    expect(screen.getByTestId('stay-detail-root')).toBeOnTheScreen();
  });
});

describe('D11 · 정본 실데이터 모양 (TRIP-940 AC-2 · BR-U1-14 · BR-U1-18)', () => {
  it('price null · amenities [] · phone null 이어도 ready 얼굴 — 가격 미확인 · 편의시설 미확인 · 전화 줄 없음', async () => {
    // 준비: LOCALDATA 정본은 가격 null 100%·편의시설 빈 배열 100%·전화 채움률 54.8%(브리프 ③).
    server.use(
      http.get(`${BASE}/stays/:stayId`, () =>
        HttpResponse.json({
          ...DETAIL,
          price: null,
          amenities: [],
          phone: null,
        })
      )
    );

    render(<StayDetailPage />, { wrapper: createGcZeroWrapper() });
    await ready();

    expect(screen.getByText('가격 미확인')).toBeOnTheScreen();
    expect(screen.getByTestId('stay-detail-amenities-empty')).toHaveTextContent(
      /미확인/
    );
    expect(screen.queryByTestId('stay-detail-phone')).toBeNull();
    // 앵커: 이웃 줄은 그대로(얼굴째 사라진 공짜 green 차단).
    expect(screen.getByTestId('stay-detail-rooms')).toHaveTextContent(/120실/);
  });
});

describe('I4·I5 · 예약하기 → 제휴 시트 → 이동 (AC-8 · AC-9)', () => {
  it('I4 · book press → 시트 마운트 + l07 본문 정확 문구, 옛 문장 없음', async () => {
    render(<StayDetailPage />, { wrapper: createGcZeroWrapper() });
    await ready();

    fireEvent.press(screen.getByTestId('stay-detail-book'));

    expect(screen.getByTestId('stay-ota-sheet')).toBeOnTheScreen();
    expect(screen.getByText(BODY)).toBeOnTheScreen();
    expect(screen.queryByText(OLD_BR_U1_30)).toBeNull();
  });

  it('I5 · 시트 [이동] → 서버 아웃바운드 URL 로 openURL (TRIP-1167)', async () => {
    render(<StayDetailPage />, { wrapper: createGcZeroWrapper() });
    await ready();

    fireEvent.press(screen.getByTestId('stay-detail-book'));
    fireEvent.press(screen.getByTestId('stay-ota-confirm'));

    await waitFor(() => expect(mockOpenURL).toHaveBeenCalledWith(OUTBOUND_URL));
    // 옛 W1 둘째 it 을 흡수했다(TRIP-1355) — 서버 아웃바운드 URL 만, 한 번만 연다(구글 검색 URL 이 아니다).
    expect(mockOpenURL).toHaveBeenCalledTimes(1);
  });

  // #2137 — 들어온 화면이 `src` 파라미터로 출처를 싣는다. 주소는 신뢰 경계라 어휘 밖 값은 버리고 붙이지 않는다.
  it.each([
    ['search', `${OUTBOUND_URL}?src=search`],
    ['assistant', `${OUTBOUND_URL}?src=assistant`],
    ['evil&x=1', OUTBOUND_URL],
  ])('I5-src · src=%s 로 들어오면 [이동]이 %s 를 연다', async (src, url) => {
    mockSearchParams = { ...mockSearchParams, src };
    render(<StayDetailPage />, { wrapper: createGcZeroWrapper() });
    await ready();

    fireEvent.press(screen.getByTestId('stay-detail-book'));
    fireEvent.press(screen.getByTestId('stay-ota-confirm'));

    await waitFor(() => expect(mockOpenURL).toHaveBeenCalledWith(url));
    expect(mockOpenURL).toHaveBeenCalledTimes(1);
  });
});

/** 서버가 담기 성공 때 돌려주는 SavedStay(openapi 201 본문 — 필수 필드 전부). */
function savedFromDetail(savedStayId: string) {
  return {
    savedStayId,
    name: DETAIL.name,
    coordConfirmed: false,
    linkedTripIds: [],
    registerRoute: 'MAP_SEARCH',
    externalSource: DETAIL.externalSource,
    externalId: DETAIL.externalId,
    lat: DETAIL.lat,
    lng: DETAIL.lng,
    createdAt: '2026-08-01T00:00:00Z',
    updatedAt: '2026-08-01T00:00:00Z',
  };
}

/**
 * 담은 목록 서버 흉내 — POST 가 성공하면 그 뒤의 GET /saved-stays 에 그 숙소가 들어 있다. 목의 두 응답이
 * 서로 모순되면(담았다고 201 을 주고 목록엔 없음) 성공 후 재조회가 찬 하트를 빈 하트로 되돌려, 담기
 * 무회귀를 잴 수 없다. `hold: true` 면 테스트가 돌려받은 함수를 부를 때까지 POST 응답을 멈춘다.
 */
function installSaveServer({ hold }: { hold: boolean }): () => void {
  let release: () => void = () => {};
  const gate = hold
    ? new Promise<void>((resolve) => {
        release = resolve;
      })
    : Promise.resolve();
  const onServer: ReturnType<typeof savedFromDetail>[] = [];
  server.use(
    http.get(`${BASE}/saved-stays`, () => HttpResponse.json(onServer)),
    http.post(`${BASE}/saved-stays`, async () => {
      await gate;
      const row = savedFromDetail(`new-${onServer.length + 1}`);
      onServer.push(row);
      return HttpResponse.json(row, { status: 201 });
    })
  );
  return () => release();
}

describe('R2 · 로그인 하트 담기는 그대로 (TRIP-1041 AC-4 · US-STAY-04 무회귀)', () => {
  it('미담김 하트를 누르면 POST 가 한 번 나가고 찬 하트로 바뀐다', async () => {
    // 준비
    signInWithDismissed(false);
    installSaveServer({ hold: false });
    render(<StayDetailPage />, { wrapper: createGcZeroWrapper() });
    await ready();
    // 앵커 — 시작은 빈 하트다.
    expect(screen.getByTestId('stay-detail-save-outline')).toBeOnTheScreen();

    // 실행 — 누르고, 나간 요청이 끝나 화면에 반영될 때까지 기다린다.
    fireEvent.press(screen.getByTestId('stay-detail-save'));
    await waitFor(() =>
      expect(hitCount('POST /api/v1/saved-stays')).toBeGreaterThanOrEqual(1)
    );
    await settleAll();

    // 단언
    expect(hitCount('POST /api/v1/saved-stays')).toBe(1);
    expect(screen.getByTestId('stay-detail-save-filled')).toBeOnTheScreen();
  });
});

describe('R3 · 같은 순간 두 번 누른 하트 (TRIP-1041 AC-3 · 맹점 4 · QA #012)', () => {
  /**
   * "같은 프레임 두 탭"을 만드는 법: `fireEvent.press` 두 번을 **바깥 `act` 하나 안에** 넣는다. 안쪽
   * act 는 바깥 act 가 끝날 때까지 화면을 다시 그리지 않으므로, 두 번째 누름도 첫 누름과 같은 화면
   * (아직 disabled 가 아닌 하트, 아직 빈 하트)을 본다(02a §5 실검증). 따로따로 부르면 첫 누름 직후
   * disabled 가 반영돼 두 번째가 무시되므로 연타를 재현하지 못한다.
   */
  it('POST 는 한 번뿐이고, 첫 요청이 끝날 때까지 하트는 잠겨 있으며, 끝나면 찬 하트가 된다', async () => {
    // 준비 — 로그인 + 담기 응답을 멈춰 둔다.
    signInWithDismissed(false);
    const release = installSaveServer({ hold: true });
    render(<StayDetailPage />, { wrapper: createGcZeroWrapper() });
    await ready();
    const heart = screen.getByTestId('stay-detail-save');
    // 앵커 — 누르기 전: 빈 하트, 눌 수 있음.
    expect(screen.getByTestId('stay-detail-save-outline')).toBeOnTheScreen();
    expect(heart).not.toBeDisabled();

    // 실행 ① — 같은 순간 두 번 누른다.
    await act(async () => {
      fireEvent.press(heart);
      fireEvent.press(heart);
    });
    await waitFor(() =>
      expect(hitCount('POST /api/v1/saved-stays')).toBeGreaterThanOrEqual(1)
    );
    await act(async () => {});

    // 단언 ① — 두 번째 누름은 요청을 만들지 않았다.
    expect(hitCount('POST /api/v1/saved-stays')).toBe(1);
    // 단언 ② (맹점 4) — 첫 요청이 아직 대기 중이면 하트는 계속 잠겨 있다. 두 번째 호출이 먼저 끝나
    // 잠금을 풀어 버리면, 다음 누름이 "담김(임시 행)"을 보고 해제로 가서 saved-id-unknown 이 된다.
    expect(screen.getByTestId('stay-detail-save')).toBeDisabled();

    // 실행 ② — 잠긴 채로 한 번 더 누른다(무동작이어야 한다).
    fireEvent.press(screen.getByTestId('stay-detail-save'));

    // 실행 ③ — 응답을 풀어 준다.
    release();
    await settleAll();

    // 단언 ③ — 끝나면 찬 하트 + 다시 누를 수 있다. 해제 요청은 한 번도 없었다.
    expect(screen.getByTestId('stay-detail-save-filled')).toBeOnTheScreen();
    expect(screen.getByTestId('stay-detail-save')).not.toBeDisabled();
    expect(hitCount('POST /api/v1/saved-stays')).toBe(1);
    expect(observedHits.filter((hit) => hit.startsWith('DELETE ')).length).toBe(
      0
    );
  });
});

describe('I8 · 저장 하트 게스트 (AC-11)', () => {
  it('게스트 하트 press → 요청 0 + /(auth)/login push', async () => {
    clearAccessToken();
    render(<StayDetailPage />, { wrapper: createGcZeroWrapper() });
    await ready();

    fireEvent.press(screen.getByTestId('stay-detail-save'));

    await waitFor(() => expect(mockPush).toHaveBeenCalledWith('/(auth)/login'));
    expect(hitCount('POST /api/v1/saved-stays')).toBe(0);
  });
});

// ── TRIP-781 · l07 error 얼굴 · 다시 보지 않기 ─────────────────────────────

/** 다음 openURL 호출을 멈춰 두고, 테스트가 원할 때 성공/실패로 풀 수 있게 한다. 풀기(`settle`)는
 * openURL 이 실제로 불린 뒤에만 채워진다. */
function holdNextOpenURL() {
  const hold: {
    resolve?: (value: boolean) => void;
    reject?: (reason: Error) => void;
  } = {};
  mockOpenURL.mockImplementationOnce(
    () =>
      new Promise<boolean>((resolve, reject) => {
        hold.resolve = resolve;
        hold.reject = reject;
      })
  );
  return hold;
}

/** 마운트 때 나간 GET /me/settings 응답이 도착하고 화면에 반영될 때까지 흘린다(02a ★9). */
async function settleSettings(): Promise<void> {
  await waitFor(() =>
    expect(
      endedHits.filter((hit) => hit === SETTINGS_GET).length
    ).toBeGreaterThanOrEqual(1)
  );
  await act(async () => {});
}

async function openErrorFace(): Promise<void> {
  mockOpenURL.mockRejectedValueOnce(new Error('cannot open'));
  fireEvent.press(screen.getByTestId('stay-detail-book'));
  fireEvent.press(screen.getByTestId('stay-ota-confirm'));
  await waitFor(() => expect(screen.getByText(ERROR_TITLE)).toBeOnTheScreen());
}

describe('I9~I12 · 이동 실패 → error 얼굴 → 재시도/취소 (TRIP-781 AC-7 · AC-8 · BR-U1-55)', () => {
  it('I9 · openURL 이 실패하면 시트가 닫히지 않고 error 얼굴로 바뀐다', async () => {
    render(<StayDetailPage />, { wrapper: createGcZeroWrapper() });
    await ready();

    await openErrorFace();

    expect(screen.getByTestId('stay-ota-sheet')).toBeOnTheScreen();
    expect(screen.getByTestId('stay-ota-retry')).toBeOnTheScreen();
    expect(screen.queryByTestId('stay-ota-confirm')).toBeNull();
  });

  it('I10 · [다시 시도]가 openURL 을 다시 부르고, 성공하면 시트가 닫힌다', async () => {
    render(<StayDetailPage />, { wrapper: createGcZeroWrapper() });
    await ready();
    await openErrorFace();
    const second = holdNextOpenURL();

    fireEvent.press(screen.getByTestId('stay-ota-retry'));
    await waitFor(() => expect(mockOpenURL).toHaveBeenCalledTimes(2));
    await act(async () => {
      second.resolve?.(true);
    });

    expect(screen.queryByTestId('stay-ota-sheet')).toBeNull();
  });

  it('I11 · 재시도도 실패하면 error 얼굴에 그대로 남는다', async () => {
    render(<StayDetailPage />, { wrapper: createGcZeroWrapper() });
    await ready();
    await openErrorFace();
    const second = holdNextOpenURL();

    fireEvent.press(screen.getByTestId('stay-ota-retry'));
    await waitFor(() => expect(mockOpenURL).toHaveBeenCalledTimes(2));
    // 실패 처리가 끝난 뒤에 본다 — 재시도 직후엔 실패 전이라도 error 제목이 보인다.
    await act(async () => {
      second.reject?.(new Error('still cannot open'));
    });

    expect(screen.getByTestId('stay-ota-sheet')).toBeOnTheScreen();
    expect(screen.getByText(ERROR_TITLE)).toBeOnTheScreen();
    expect(mockOpenURL).toHaveBeenCalledTimes(2);
  });

  it('I12 · error 얼굴의 [취소]는 시트를 닫고, 다음 [예약하기]는 default 얼굴에서 시작한다', async () => {
    render(<StayDetailPage />, { wrapper: createGcZeroWrapper() });
    await ready();
    await openErrorFace();

    fireEvent.press(screen.getByTestId('stay-ota-cancel'));
    expect(screen.queryByTestId('stay-ota-sheet')).toBeNull();

    fireEvent.press(screen.getByTestId('stay-detail-book'));

    expect(screen.getByText(BODY)).toBeOnTheScreen();
    expect(screen.queryByText(ERROR_TITLE)).toBeNull();
  });
});

// ── TRIP-778 · "다시 보지 않기" 저장처 = 서버 /me/settings (AC-10 · D9) ─────────

describe('G1 · 게스트 (TRIP-778 D9)', () => {
  // TRIP-1019 #018 — 체크박스·고지는 제휴 모드에만 있다(폴백 얼굴엔 없음, 01b Q3).
  inAffiliateMode();

  it('게스트는 서버 설정을 조회하지 않고, 시트는 뜨되 "다시 보지 않기"가 없다', async () => {
    // 준비: 게스트(토큰 없음). 핸들러는 걸어 두되 불리면 안 된다.
    installSettingsServer();
    render(<StayDetailPage />, { wrapper: createGcZeroWrapper() });
    await ready();
    await act(async () => {});

    // 실행
    fireEvent.press(screen.getByTestId('stay-detail-book'));

    // 단언(긍정 앵커): 고지 시트는 뜬다.
    expect(screen.getByText(BODY)).toBeOnTheScreen();
    // 단언(얼굴 앵커): 제휴 얼굴이다 — 목이 안 먹혀 폴백 얼굴이 떠도 체크박스 부재는 참이라 공허해진다(5-b 참고-1).
    expect(screen.getByTestId('stay-ota-notice-box')).toBeOnTheScreen();
    // 단언: 저장할 곳이 없으니 체크박스를 보이지 않는다.
    expect(screen.queryByTestId('stay-ota-dont-show')).toBeNull();
    // 단언: 로그인이 필요한 조회를 보내지 않았다(onUnhandledRequest 는 실패를 로그만 하므로 직접 센다).
    expect(hitCount(SETTINGS_GET)).toBe(0);
  });
});

describe('G2 · 캐시가 남은 게스트 (TRIP-778 D9 · 5-b 경고-1)', () => {
  // TRIP-1019 #018 — 체크박스·고지는 제휴 모드에만 있다(폴백 얼굴엔 없음, 01b Q3).
  inAffiliateMode();

  it('이전 계정의 dismissed:true 가 캐시에 남아 있어도, 게스트는 고지 시트를 본다', async () => {
    // 준비: 세션 만료(토큰만 지워짐 — beforeEach 의 clearAccessToken) + 캐시는 그대로인 상태.
    // gcTime: Infinity — 관찰자가 붙기 전에 캐시가 수거되지 않게(앱 기본 5분과 같은 효과).
    installSettingsServer();
    const client = newTestQueryClient();
    client.setQueryData(getGetMeSettingsQueryKey(), {
      affiliateNoticeDismissed: true,
    });
    render(<StayDetailPage />, {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    });
    await ready();
    await act(async () => {});

    // 실행
    fireEvent.press(screen.getByTestId('stay-detail-book'));

    // 단언: 바로 이동하지 않고 고지 시트가 뜬다.
    expect(screen.getByText(BODY)).toBeOnTheScreen();
    expect(screen.getByTestId('stay-ota-notice-box')).toBeOnTheScreen();
    expect(mockOpenURL).not.toHaveBeenCalled();
    // 단언: 게스트라 체크박스는 없고(D9), 조회도 보내지 않았다(G1 과 같은 계약).
    expect(screen.queryByTestId('stay-ota-dont-show')).toBeNull();
    expect(hitCount(SETTINGS_GET)).toBe(0);
  });
});

describe('F1 · 저장 실패는 고지 쪽으로 닫힌다 (TRIP-778 · 5-b 경고-2)', () => {
  // TRIP-1019 #018 — 체크박스·고지는 제휴 모드에만 있다(폴백 얼굴엔 없음, 01b Q3).
  inAffiliateMode();

  it('오프라인 — PATCH 와 재조회 GET 이 모두 실패하면, 다시 눌렀을 때 시트가 또 뜬다', async () => {
    // 준비: 로그인 · 첫 GET 만 dismissed:false 로 성공하고, 그 뒤 GET·PATCH 는 네트워크 오류.
    setAccessToken('valid-access');
    let gets = 0;
    server.use(
      http.get(`${BASE}/me/settings`, () => {
        gets += 1;
        return gets === 1
          ? HttpResponse.json({ affiliateNoticeDismissed: false })
          : HttpResponse.error();
      }),
      http.patch(`${BASE}/me/settings`, async ({ request }) => {
        patchBodies.push(await request.json());
        return HttpResponse.error();
      })
    );
    render(<StayDetailPage />, { wrapper: createGcZeroWrapper() });
    await ready();
    await settleSettings();

    // 실행 ①: 체크하고 [이동] — 저장 요청이 나가서 실패한다.
    fireEvent.press(screen.getByTestId('stay-detail-book'));
    fireEvent.press(screen.getByTestId('stay-ota-dont-show'));
    fireEvent.press(screen.getByTestId('stay-ota-confirm'));
    await waitFor(() => expect(mockOpenURL).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(
        endedHits.filter((hit) => hit === 'PATCH /api/v1/me/settings')
      ).toHaveLength(1)
    );
    // 실패 뒤에 나간 요청(재조회 등)이 있으면 그것까지 끝나기를 기다린다.
    await act(async () => {});
    await waitFor(() => expect(endedHits).toHaveLength(observedHits.length));
    await act(async () => {});
    expect(patchBodies).toEqual([{ affiliateNoticeDismissed: true }]);

    // 실행 ②: 같은 화면에서 다시 [예약하기].
    fireEvent.press(screen.getByTestId('stay-detail-book'));

    // 단언: 실패한 저장이 "다시 보지 않기"로 남지 않았다 — 시트가 뜨고, 이동은 1번 그대로다.
    expect(screen.getByText(BODY)).toBeOnTheScreen();
    expect(mockOpenURL).toHaveBeenCalledTimes(1);
  });

  it('F2 · 처음부터 오프라인 — 첫 GET 도 실패해 이전 값이 없어도, 다시 눌렀을 때 시트가 또 뜬다', async () => {
    // 준비: 로그인 · GET·PATCH 모두 처음부터 네트워크 오류 — 캐시에 되돌릴 이전 값이 없다.
    setAccessToken('valid-access');
    server.use(
      http.get(`${BASE}/me/settings`, () => HttpResponse.error()),
      http.patch(`${BASE}/me/settings`, async ({ request }) => {
        patchBodies.push(await request.json());
        return HttpResponse.error();
      })
    );
    render(<StayDetailPage />, { wrapper: createGcZeroWrapper() });
    await ready();
    await settleSettings();

    // 실행 ①: 모르는 상태라 시트가 뜬다 → 체크하고 [이동] — 저장 요청이 나가서 실패한다.
    fireEvent.press(screen.getByTestId('stay-detail-book'));
    fireEvent.press(screen.getByTestId('stay-ota-dont-show'));
    fireEvent.press(screen.getByTestId('stay-ota-confirm'));
    await waitFor(() => expect(mockOpenURL).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(
        endedHits.filter((hit) => hit === 'PATCH /api/v1/me/settings')
      ).toHaveLength(1)
    );
    await act(async () => {});
    await waitFor(() => expect(endedHits).toHaveLength(observedHits.length));
    await act(async () => {});
    expect(patchBodies).toEqual([{ affiliateNoticeDismissed: true }]);

    // 실행 ②: 같은 화면에서 다시 [예약하기].
    fireEvent.press(screen.getByTestId('stay-detail-book'));

    // 단언: 낙관값 true 가 남지 않았다 — 시트가 뜨고, 이동은 1번 그대로다.
    expect(screen.getByText(BODY)).toBeOnTheScreen();
    expect(mockOpenURL).toHaveBeenCalledTimes(1);
  });
});

describe('I13~I16 · "다시 보지 않기" 저장 = PATCH /me/settings (TRIP-778 AC-10 · 781 AC-9 재작성)', () => {
  // TRIP-1019 #018 — 체크박스·고지는 제휴 모드에만 있다(폴백 얼굴엔 없음, 01b Q3).
  inAffiliateMode();

  it('I13 · 체크하고 [이동]을 누르면 {affiliateNoticeDismissed:true} 한 필드를 한 번 보낸다', async () => {
    signInWithDismissed(false);
    render(<StayDetailPage />, { wrapper: createGcZeroWrapper() });
    await ready();
    await settleSettings();
    fireEvent.press(screen.getByTestId('stay-detail-book'));

    fireEvent.press(screen.getByTestId('stay-ota-dont-show'));
    expect(screen.getByTestId('stay-ota-dont-show')).toBeChecked();
    fireEvent.press(screen.getByTestId('stay-ota-confirm'));

    // 단언(완전일치 · 배열): 한 번 · 이 필드만 · 값 방향 true(다시 보지 않음).
    await waitFor(() => expect(patchBodies).toHaveLength(1));
    expect(patchBodies).toEqual([{ affiliateNoticeDismissed: true }]);
    await waitFor(() => expect(mockOpenURL).toHaveBeenCalledTimes(1));
  });

  it('I14 · 이동이 실패해도(error 얼굴) 저장 요청은 이미 나갔다 — 이동 결과와 무관', async () => {
    signInWithDismissed(false);
    mockOpenURL.mockRejectedValueOnce(new Error('cannot open'));
    render(<StayDetailPage />, { wrapper: createGcZeroWrapper() });
    await ready();
    await settleSettings();
    fireEvent.press(screen.getByTestId('stay-detail-book'));

    fireEvent.press(screen.getByTestId('stay-ota-dont-show'));
    fireEvent.press(screen.getByTestId('stay-ota-confirm'));

    await waitFor(() =>
      expect(screen.getByText(ERROR_TITLE)).toBeOnTheScreen()
    );
    await waitFor(() => expect(patchBodies).toHaveLength(1));
    expect(patchBodies).toEqual([{ affiliateNoticeDismissed: true }]);
  });

  it('I15 · 체크하고 [취소]하거나, 체크 없이 [이동]하면 저장하지 않는다', async () => {
    signInWithDismissed(false);
    render(<StayDetailPage />, { wrapper: createGcZeroWrapper() });
    await ready();
    await settleSettings();

    // 체크 → 취소.
    fireEvent.press(screen.getByTestId('stay-detail-book'));
    fireEvent.press(screen.getByTestId('stay-ota-dont-show'));
    fireEvent.press(screen.getByTestId('stay-ota-cancel'));
    // 체크 없이 → 이동. openURL 호출이 "핸들러가 실제로 돌았다"는 앵커다.
    fireEvent.press(screen.getByTestId('stay-detail-book'));
    fireEvent.press(screen.getByTestId('stay-ota-confirm'));
    await waitFor(() => expect(mockOpenURL).toHaveBeenCalledTimes(1));
    await act(async () => {});

    expect(patchBodies).toEqual([]);
  });

  it('I16 · 시트를 다시 열면 체크는 해제 상태로 시작한다', async () => {
    signInWithDismissed(false);
    render(<StayDetailPage />, { wrapper: createGcZeroWrapper() });
    await ready();
    await settleSettings();
    fireEvent.press(screen.getByTestId('stay-detail-book'));
    fireEvent.press(screen.getByTestId('stay-ota-dont-show'));
    fireEvent.press(screen.getByTestId('stay-ota-cancel'));

    fireEvent.press(screen.getByTestId('stay-detail-book'));

    expect(screen.getByTestId('stay-ota-dont-show')).not.toBeChecked();
  });
});

describe('I17~I21 · 서버 값이 켜져 있으면 시트 생략, 모르면 고지 쪽 (TRIP-778 AC-10 · 781 AC-10·11 재작성)', () => {
  // TRIP-1019 #018 — 체크박스·고지는 제휴 모드에만 있다(폴백 얼굴엔 없음, 01b Q3).
  inAffiliateMode();

  it('I17 · 서버 값 true → [예약하기]가 시트 없이 바로 서버 아웃바운드를 연다', async () => {
    signInWithDismissed(true);
    render(<StayDetailPage />, { wrapper: createGcZeroWrapper() });
    await ready();
    await settleSettings();

    fireEvent.press(screen.getByTestId('stay-detail-book'));

    await waitFor(() => expect(mockOpenURL).toHaveBeenCalledWith(OUTBOUND_URL));
    expect(mockOpenURL).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('stay-ota-sheet')).toBeNull();
    // 앵커: 값은 서버에서 읽었다.
    expect(hitCount(SETTINGS_GET)).toBeGreaterThanOrEqual(1);
  });

  it('I18 · 생략 경로에서 이동이 실패하면 error 얼굴 시트가 뜬다(침묵 금지)', async () => {
    signInWithDismissed(true);
    mockOpenURL.mockRejectedValueOnce(new Error('cannot open'));
    render(<StayDetailPage />, { wrapper: createGcZeroWrapper() });
    await ready();
    await settleSettings();

    fireEvent.press(screen.getByTestId('stay-detail-book'));

    await waitFor(() =>
      expect(screen.getByText(ERROR_TITLE)).toBeOnTheScreen()
    );
    expect(screen.getByTestId('stay-ota-sheet')).toBeOnTheScreen();
    expect(screen.queryByTestId('stay-ota-dont-show')).toBeNull();
  });

  it('I19 · 서버 값을 아직 못 받았으면 시트를 띄운다(고지 쪽으로 닫힌 실패)', async () => {
    // 준비: 로그인 + 응답하지 않는 GET.
    setAccessToken('valid-access');
    server.use(
      http.get(`${BASE}/me/settings`, () => new Promise<never>(() => {}))
    );
    render(<StayDetailPage />, { wrapper: createGcZeroWrapper() });
    await ready();
    await waitFor(() => expect(hitCount(SETTINGS_GET)).toBe(1));

    fireEvent.press(screen.getByTestId('stay-detail-book'));

    expect(screen.getByText(BODY)).toBeOnTheScreen();
    expect(mockOpenURL).not.toHaveBeenCalled();
  });

  it('I20 · 서버 조회가 실패해도(500) 시트를 띄운다', async () => {
    setAccessToken('valid-access');
    server.use(
      http.get(`${BASE}/me/settings`, () =>
        HttpResponse.json({}, { status: 500 })
      )
    );
    render(<StayDetailPage />, { wrapper: createGcZeroWrapper() });
    await ready();
    await settleSettings();

    fireEvent.press(screen.getByTestId('stay-detail-book'));

    expect(screen.getByText(BODY)).toBeOnTheScreen();
    expect(mockOpenURL).not.toHaveBeenCalled();
  });

  it('I21 · 체크하고 이동한 뒤 다시 들어오면 시트 없이 바로 이동한다(PATCH → GET 서버 왕복)', async () => {
    signInWithDismissed(false);
    const first = render(<StayDetailPage />, {
      wrapper: createGcZeroWrapper(),
    });
    await ready();
    await settleSettings();
    fireEvent.press(screen.getByTestId('stay-detail-book'));
    fireEvent.press(screen.getByTestId('stay-ota-dont-show'));
    fireEvent.press(screen.getByTestId('stay-ota-confirm'));
    await waitFor(() => expect(mockOpenURL).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(patchBodies).toHaveLength(1));
    first.unmount();

    // 재진입 = 새 캐시(createWrapper 가 QueryClient 를 새로 만든다) — 값은 서버에서만 온다.
    endedHits = [];
    render(<StayDetailPage />, { wrapper: createGcZeroWrapper() });
    await ready();
    await settleSettings();
    fireEvent.press(screen.getByTestId('stay-detail-book'));

    await waitFor(() => expect(mockOpenURL).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId('stay-ota-sheet')).toBeNull();
  });
});

describe('I22~I24 · 같은 화면 재누름·체크 해제 (781 AC-9·10 → TRIP-778 서버 기준)', () => {
  // TRIP-1019 #018 — 체크박스·고지는 제휴 모드에만 있다(폴백 얼굴엔 없음, 01b Q3).
  inAffiliateMode();

  it('I22 · 체크 없이 [이동]한 뒤 같은 화면에서 다시 누르면 고지 시트가 또 뜬다', async () => {
    signInWithDismissed(false);
    render(<StayDetailPage />, { wrapper: createGcZeroWrapper() });
    await ready();
    await settleSettings();
    fireEvent.press(screen.getByTestId('stay-detail-book'));
    fireEvent.press(screen.getByTestId('stay-ota-confirm'));
    await waitFor(() => expect(mockOpenURL).toHaveBeenCalledTimes(1));
    await act(async () => {});

    fireEvent.press(screen.getByTestId('stay-detail-book'));

    expect(screen.getByText(BODY)).toBeOnTheScreen();
    expect(mockOpenURL).toHaveBeenCalledTimes(1);
  });

  it('I23 · 체크하고 [이동]한 뒤 같은 화면에서 다시 누르면 시트 없이 바로 이동한다', async () => {
    signInWithDismissed(false);
    render(<StayDetailPage />, { wrapper: createGcZeroWrapper() });
    await ready();
    await settleSettings();
    fireEvent.press(screen.getByTestId('stay-detail-book'));
    fireEvent.press(screen.getByTestId('stay-ota-dont-show'));
    fireEvent.press(screen.getByTestId('stay-ota-confirm'));
    await waitFor(() => expect(mockOpenURL).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(patchBodies).toHaveLength(1));
    await act(async () => {});

    fireEvent.press(screen.getByTestId('stay-detail-book'));

    await waitFor(() => expect(mockOpenURL).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId('stay-ota-sheet')).toBeNull();
  });

  it('I24 · 체크했다 다시 풀고 [이동]하면 저장하지 않고, 다시 들어오면 시트가 뜬다', async () => {
    signInWithDismissed(false);
    const first = render(<StayDetailPage />, {
      wrapper: createGcZeroWrapper(),
    });
    await ready();
    await settleSettings();
    fireEvent.press(screen.getByTestId('stay-detail-book'));
    fireEvent.press(screen.getByTestId('stay-ota-dont-show'));
    fireEvent.press(screen.getByTestId('stay-ota-dont-show'));
    fireEvent.press(screen.getByTestId('stay-ota-confirm'));
    await waitFor(() => expect(mockOpenURL).toHaveBeenCalledTimes(1));
    await act(async () => {});
    expect(patchBodies).toEqual([]);
    first.unmount();

    endedHits = [];
    render(<StayDetailPage />, { wrapper: createGcZeroWrapper() });
    await ready();
    await settleSettings();
    fireEvent.press(screen.getByTestId('stay-detail-book'));

    expect(screen.getByText(BODY)).toBeOnTheScreen();
    expect(mockOpenURL).toHaveBeenCalledTimes(1);
  });
});

// TRIP-989 A-2 → TRIP-1019 #017(결정 5) — 공유 문구에 주소를 붙인다. 단 응답에 주소가 **있을 때만**
// (`StayDetail.address` 는 옵셔널이라 null · 키 없음 · 빈 문자열이 모두 올 수 있다 — 브리프 맹점 ②:
// `buildPlaceShareMessage` 선례는 null 만 막아 키가 빠지면 "undefined" 가 공유된다). 딥링크·지도 URL 은
// 계약이 없어 붙이지 않는다 — message 를 완전일치로 재 그것까지 막는다. 진짜 Share.share 는 네이티브
// 모듈이라 스파이로 막고, 끝에서 원래 함수로 되돌린다.
describe('A-2 · 공유 → Share.share(이름 + 있으면 주소) (TRIP-1019 #017 · TRIP-989 · INV-4)', () => {
  async function shareMessageFor(detail: StayDetail): Promise<unknown> {
    server.use(
      http.get(`${BASE}/stays/:stayId`, () => HttpResponse.json(detail))
    );
    const spy = jest
      .spyOn(Share, 'share')
      .mockResolvedValue({ action: 'sharedAction' } as never);
    try {
      render(<StayDetailPage />, { wrapper: createGcZeroWrapper() });
      await ready();

      fireEvent.press(screen.getByTestId('stay-detail-share'));

      expect(spy).toHaveBeenCalledTimes(1);
      return spy.mock.calls[0][0].message;
    } finally {
      spy.mockRestore();
    }
  }

  it('주소가 있으면 message 가 "{이름}\\n{주소}" 다', async () => {
    const message = await shareMessageFor(DETAIL);

    expect(message).toBe(`${DETAIL.name}\n${DETAIL.address}`);
  });

  it('주소가 null 이면 message 는 이름뿐이다', async () => {
    const message = await shareMessageFor({ ...DETAIL, address: null });

    expect(message).toBe(DETAIL.name);
  });

  it('주소 키가 아예 없으면(undefined) 이름뿐이고, "undefined" 글자가 새지 않는다', async () => {
    const { address: _omitted, ...withoutAddress } = DETAIL;
    const message = await shareMessageFor(withoutAddress);

    expect(message).toBe(DETAIL.name);
    expect(String(message)).not.toContain('undefined');
  });

  it('주소가 빈 문자열이면 이름뿐이다(빈 줄을 붙이지 않는다)', async () => {
    const message = await shareMessageFor({ ...DETAIL, address: '' });

    expect(message).toBe(DETAIL.name);
  });
});

// TRIP-1167 — [이동]이 서버 아웃바운드(제휴 딥링크)가 됐으니 시트는 제휴 얼굴이다: 수수료 고지(BR-U1-30)·
// "다시 보지 않기"(로그인)·"{OTA명}로 이동". 이 describe 는 목을 안 바꾼다 = 실제 `stayOutboundMode` 가 판정한다
// — 그 함수가 'webSearch' 로 되돌아가면 여기가 red 다(위 affiliate describe 들은 목으로 못박혀 있어 못 잡는다).
// 웹검색 얼굴 자체는 시트 단위 테스트(OtaChoiceSheet W 절)가 계속 지킨다.
describe('W1 · 기본 얼굴 = 제휴 — 수수료 고지 있음 · 서버 아웃바운드로 이동 (TRIP-1167 · BR-U1-30)', () => {
  it('로그인 사용자가 [외부에서 예약하기]를 누르면 시트에 수수료 안내·체크박스가 있고 버튼이 "네이버로 이동"이다', async () => {
    signInWithDismissed(false);
    render(<StayDetailPage />, { wrapper: createGcZeroWrapper() });
    await ready();
    await settleSettings();

    fireEvent.press(screen.getByTestId('stay-detail-book'));

    // 앵커: 시트는 떴다.
    expect(screen.getByTestId('stay-ota-sheet')).toBeOnTheScreen();
    expect(screen.getByText(BODY)).toBeOnTheScreen();
    // 정상: 수수료 고지 박스·문구가 있다(BR-U1-30).
    expect(screen.getByTestId('stay-ota-notice-box')).toBeOnTheScreen();
    expect(screen.getByText(/제휴 수수료/)).toBeOnTheScreen();
    // 정상: 로그인 사용자는 "다시 보지 않기"가 있다.
    expect(screen.getByTestId('stay-ota-dont-show')).toBeOnTheScreen();
    // 정상: 확인 버튼은 제휴 라벨, 폴백 라벨이 아니다.
    expect(screen.getByTestId('stay-ota-confirm')).toHaveTextContent(
      '네이버로 이동'
    );
    expect(screen.queryByText('검색 결과로 이동')).toBeNull();
  });
});

// B안(2026-11-01) — 지운 StayDetailScreen.test.tsx 가 props 로 만들던 얼굴을 응답 모양으로 만든다.
// 지도 center·핀 kind·실 MapView 단언은 옮기지 않았다(README 판정 4 — 통과형 지도 목 위 prop 전달) →
// 기능 지도 `stay-detail.md` 의 `stay-detail-map` 줄로 실화면 QA 에 넘겼다.
describe('화면 얼굴 — 응답 모양마다 무엇을 그리나', () => {
  const FAIL_TITLE = '숙소 정보를 불러올 수 없어요';
  const FAIL_SUBTITLE = '다시 시도하거나 목록으로 돌아가세요';

  function answerDetail(detail: StayDetail): void {
    server.use(
      http.get(`${BASE}/stays/:stayId`, () => HttpResponse.json(detail))
    );
  }

  it('ready 얼굴 — "1박"·리뷰·평점·일정에 추가 없이 칩마다 아이콘·제휴 고지·이름 붙은 원 버튼 셋을 그린다', async () => {
    // 준비 + 실행
    render(<StayDetailPage />, { wrapper: createGcZeroWrapper() });
    await ready();

    // 단언 — 금지 표면(TRIP-940 AC-12 · TRIP-1041 AC-1 · Q6)
    expect(screen.queryByText(/1박/)).toBeNull();
    expect(screen.queryAllByText(/리뷰|평점/)).toHaveLength(0);
    expect(screen.queryByText('일정에 추가')).toBeNull();
    expect(screen.queryByTestId('stay-detail-addtotrip')).toBeNull();
    // 단언 — 칩마다 아이콘 leaf · 하단 제휴 고지
    DETAIL.amenities.forEach((value) => {
      expect(
        within(screen.getByTestId(`stay-detail-amenity-${value}`)).getByTestId(
          `stay-detail-amenity-icon-${value}`
        )
      ).toBeOnTheScreen();
    });
    expect(
      screen.getByTestId('stay-detail-affiliate-notice')
    ).toBeOnTheScreen();
    // 단언 — 원 버튼 이름(TRIP-1302). 라벨이 없으면 iOS 가 testID 를 읽는다.
    expect(screen.getByRole('button', { name: '뒤로' })).toHaveProp(
      'testID',
      'stay-detail-back'
    );
    expect(screen.getByRole('button', { name: '공유' })).toHaveProp(
      'testID',
      'stay-detail-share'
    );
    expect(
      screen.getByRole('button', { name: `${DETAIL.name} 저장` })
    ).toHaveProp('testID', 'stay-detail-save');
  });

  it('담으면 하트가 selected 가 되고 이름은 그대로다 (TRIP-1281)', async () => {
    // 준비
    signInWithDismissed(false);
    installSaveServer({ hold: false });
    render(<StayDetailPage />, { wrapper: createGcZeroWrapper() });
    await ready();
    const name = `${DETAIL.name} 저장`;
    expect(screen.getByRole('button', { name })).not.toBeSelected();

    // 실행
    fireEvent.press(screen.getByTestId('stay-detail-save'));
    await waitFor(() =>
      expect(screen.getByTestId('stay-detail-save-filled')).toBeOnTheScreen()
    );
    await settleAll();

    // 단언
    expect(screen.getByRole('button', { name })).toBeSelected();
  });

  it('편의시설 8개(모르는 코드 섞임)도 하나도 숨기지 않고 칩마다 아이콘을 그린다 (TRIP-918)', async () => {
    // 준비 — 앞 4개는 아이콘 매핑이 있는 값, 뒤 4개는 폴백.
    const POOL = [
      '주차',
      '조식',
      '와이파이',
      '오션뷰',
      '사우나',
      '수영장',
      '피트니스',
      '바베큐',
    ];
    answerDetail({ ...DETAIL, amenities: POOL });

    // 실행
    render(<StayDetailPage />, { wrapper: createGcZeroWrapper() });
    await ready();

    // 단언
    const row = screen.getByTestId('stay-detail-amenities');
    expect(
      within(row).getAllByTestId(/^stay-detail-amenity-(?!icon-)/)
    ).toHaveLength(POOL.length);
    POOL.forEach((value) => {
      expect(
        within(screen.getByTestId(`stay-detail-amenity-${value}`)).getByTestId(
          `stay-detail-amenity-icon-${value}`
        )
      ).toBeOnTheScreen();
    });
    expect(screen.queryAllByText(/^\+\d+$/)).toHaveLength(0);
  });

  it('주소·객실이 null 이면 "미확인", 전화가 null 이면 줄째 없고 "미확인"을 따로 늘리지 않는다 (BR-U1-18)', async () => {
    // 준비
    answerDetail({ ...DETAIL, address: null, rooms: null, phone: null });

    // 실행
    render(<StayDetailPage />, { wrapper: createGcZeroWrapper() });
    await ready();

    // 단언 — 미확인은 주소·객실 두 자리뿐("null실"·전화 미확인 없음).
    expect(screen.getByTestId('stay-detail-address')).toHaveTextContent(
      /미확인/
    );
    const rooms = screen.getByTestId('stay-detail-rooms');
    expect(rooms).toHaveTextContent(/미확인/);
    expect(rooms).not.toHaveTextContent(/실$/);
    expect(screen.queryByTestId('stay-detail-phone')).toBeNull();
    expect(screen.queryAllByText(/미확인/)).toHaveLength(2);
  });

  it('로딩 얼굴엔 실패 문구가 없고 뒤로는 "뒤로"로 읽힌다', async () => {
    // 준비
    const release = holdDetail();

    // 실행
    render(<StayDetailPage />, { wrapper: createGcZeroWrapper() });
    const face = await screen.findByTestId('stay-detail-loading');

    // 단언 — 공유 원도 ready 얼굴에만 있다(TRIP-989).
    expect(screen.queryByText(FAIL_TITLE)).toBeNull();
    expect(screen.queryByTestId('stay-detail-share')).toBeNull();
    expect(
      within(face).getByRole('button', { name: '뒤로' })
    ).toBeOnTheScreen();

    release();
    await ready();
  });

  it.each([
    [404, 'stay-detail-notfound'],
    [400, 'stay-detail-invalid'],
    [500, 'stay-detail-error'],
  ] as const)(
    '%s 얼굴은 Figma e03 문구를 그대로 쓰고 뒤로는 "뒤로"로 읽힌다 (TRIP-940 Q2)',
    async (status, faceId) => {
      // 준비
      answerDetailWith(status);

      // 실행
      render(<StayDetailPage />, { wrapper: createGcZeroWrapper() });
      const face = await screen.findByTestId(faceId);

      // 단언
      expect(within(face).getByText(FAIL_TITLE)).toBeOnTheScreen();
      expect(within(face).getByText(FAIL_SUBTITLE)).toBeOnTheScreen();
      expect(
        within(face).getByRole('button', { name: '뒤로' })
      ).toBeOnTheScreen();
    }
  );

  it('ready 얼굴의 공유는 공유만 하고(하트·로그인 이동 없음), 뒤로는 이전 화면으로 간다', async () => {
    // 준비 — 게스트라 하트가 잘못 눌리면 로그인 push 가 찍힌다.
    const spy = jest
      .spyOn(Share, 'share')
      .mockResolvedValue({ action: 'sharedAction' } as never);
    try {
      render(<StayDetailPage />, { wrapper: createGcZeroWrapper() });
      await ready();

      // 실행 ① — 공유
      fireEvent.press(screen.getByTestId('stay-detail-share'));
      await act(async () => {});

      // 단언 ①
      expect(spy).toHaveBeenCalledTimes(1);
      expect(mockPush).not.toHaveBeenCalled();

      // 실행 ② — 뒤로
      fireEvent.press(screen.getByTestId('stay-detail-back'));

      // 단언 ②
      expect(mockBack).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });
});

/**
 * TRIP-1754 · 저장 숙소 조회가 **실패했는데 하트가 "안 담김"으로 보이는** 문제(INV-4) — 실제 500 응답으로 잰다.
 * 하트는 상세 조회가 성공해 `ready` 얼굴이 뜬 뒤에만 그려지므로, 토스트도 **그 얼굴에서만** 뜬다.
 *
 *  - **SD1** 상세 200 + `GET /saved-stays` 500 → 토스트(문구·오류 아이콘) · 하트가 눌린다(비활성 아님).
 *  - **SD2** 상세가 아직 로딩 중이면(하트 없음) 토스트도 아직 없고, 상세가 도착하면 그때 뜬다.
 *  - **SD3** 상세 404(없음 얼굴) + 저장 목록 500 → 토스트 없음. **SD4** 둘 다 성공이면 토스트 없음.
 */
describe('TRIP-1754 · 저장 숙소 조회 실패 — 토스트 · 하트', () => {
  const TOAST = 'saved-list-load-error';
  const TOAST_TEXT = '저장 목록을 불러오지 못했어요';

  function renderWithToast(): void {
    render(
      <WithToastHost>
        <StayDetailPage />
      </WithToastHost>,
      { wrapper: createGcZeroWrapper() }
    );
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
  async function pause(ms = 100): Promise<void> {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, ms));
    });
  }

  it('SD1 상세 200 + 저장 숙소 500 → 토스트 · 하트는 눌린다(비활성 아님)', async () => {
    // 준비
    signInWithDismissed(false);
    failSavedList();

    // 실행
    renderWithToast();
    await ready();
    const toast = await screen.findByTestId(TOAST);

    // 단언
    expect(within(toast).getByText(TOAST_TEXT)).toBeOnTheScreen();
    expect(screen.getByTestId(`${TOAST}-error-icon`)).toBeOnTheScreen();
    expect(screen.getByTestId('stay-detail-save')).not.toBeDisabled();
  });

  it('SD2 상세가 로딩 중인 동안엔 토스트가 없고, 상세가 도착하면 그때 1개 뜬다', async () => {
    // 준비 — 저장 목록은 곧바로 500, 상세 응답은 문 뒤.
    signInWithDismissed(false);
    failSavedList();
    const release = holdDetail();

    // 실행 ①
    renderWithToast();
    await screen.findByTestId('stay-detail-loading');
    await waitFor(() =>
      expect(hitCount('GET /api/v1/saved-stays')).toBeGreaterThanOrEqual(1)
    );
    await pause();

    // 단언 ① — 하트가 없는 로딩 얼굴 위엔 토스트도 없다(긍정 앵커: 로딩 얼굴이 떠 있다).
    expect(screen.getByTestId('stay-detail-loading')).toBeOnTheScreen();
    expect(screen.queryByTestId(TOAST)).toBeNull();

    // 실행 ② — 상세가 도착한다.
    release();
    await ready();

    // 단언 ②
    expect(
      within(await screen.findByTestId(TOAST)).getByText(TOAST_TEXT)
    ).toBeOnTheScreen();
  });

  it('SD3 상세 404(없음 얼굴) + 저장 숙소 500 → 하트가 없는 얼굴이라 토스트가 없다', async () => {
    // 준비
    signInWithDismissed(false);
    failSavedList();
    answerDetailWith(404);

    // 실행
    renderWithToast();
    await screen.findByTestId('stay-detail-notfound');
    await waitFor(() =>
      expect(hitCount('GET /api/v1/saved-stays')).toBeGreaterThanOrEqual(1)
    );
    await pause();

    // 단언
    expect(screen.queryByTestId('stay-detail-save')).toBeNull();
    expect(screen.queryByTestId(TOAST)).toBeNull();
  });

  it('SD4 상세·저장 숙소 모두 성공이면 토스트가 없다', async () => {
    // 준비
    signInWithDismissed(false);

    // 실행
    renderWithToast();
    await ready();
    await pause();

    // 단언 — (앞 테스트의 토스트가 샌 거라면 여기서 red 로 드러난다: 파일 최상위 afterEach 가 비운다.)
    expect(screen.getByTestId('stay-detail-save-outline')).toBeOnTheScreen();
    expect(screen.queryByTestId(TOAST)).toBeNull();
  });

  // 5-b 후 심판 보강(03b W1·W2) — SD1~SD4 는 "새 마운트 + 첫 응답이 곧바로 500"이라 훅의 두 표식(`loadFailed` 모름 ·
  // `loadFailureConfirmed` 확정)이 같은 값이다. 둘이 갈리는 구간(실패 캐시 위 재마운트의 응답 대기)과 effect 의존 배열(1회)은 아래가 문다.
  it('SD5 실패 캐시 위에 다시 열면 — 재조회 중엔 토스트 없음 · 실패로 굳으면 1회 · 그 뒤 재조회엔 다시 안 뜬다', async () => {
    // 준비 — 저장 숙소 응답 큐: ① 500 ② 문 뒤에서 500 ③ 500. 캐시가 남는 클라이언트로 두 번 그린다.
    signInWithDismissed(false);
    const gate = createGate();
    const replies: ('500' | 'hold500')[] = ['500', 'hold500', '500'];
    let savedGets = 0;
    server.use(
      http.get(`${BASE}/saved-stays`, async () => {
        savedGets += 1;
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
          <StayDetailPage />
        </WithToastHost>,
        { wrapper: createWrapper(client) }
      );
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
      await ready();
      await waitFor(() => expect(savedGets).toBe(2));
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
      await waitFor(() => expect(savedGets).toBe(3));
      await pause();

      // 단언 ④ — 재조회가 정말 나갔는데도(앵커) 같은 화면에선 또 쏘지 않는다.
      expect(screen.queryByTestId(TOAST)).toBeNull();
    } finally {
      gate.release();
    }
  });
});
