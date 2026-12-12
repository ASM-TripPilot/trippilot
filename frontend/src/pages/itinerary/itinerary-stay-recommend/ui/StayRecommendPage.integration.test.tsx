import type { ReactNode } from 'react';
import { http, HttpResponse } from 'msw';
import { QueryClientProvider } from '@tanstack/react-query';
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react-native';

import type {
  StayRecommendCandidate,
  StayRecommendView,
} from '../model/stayRecommend';
import { server } from '@/mocks/server';
import * as Linking from 'expo-linking';
import type {
  AssignBaseRequest,
  BaseAssignment,
  CuratedStay,
  Trip,
} from '@/shared/api/index.schemas';
import { clearAccessToken, setAccessToken } from '@/shared/api/tokenManager';

import { StayRecommendPage } from './StayRecommendPage';
import { createWrapper, newTestQueryClient } from '@/test-support/queryRender';
import { getGetSavedStaysQueryKey } from '@/shared/api/index.hooks';
import { resetToast, WithToastHost } from '@/test-support/toastHarness';

/**
 * TRIP-800 · h15 페이지 배선 — **완료조건 "거점 지정 후 h14 복귀 통합 테스트"** + 무데이터 얼굴(AC-10·11·12).
 *
 * 무엇을 보장하나:
 *  - 🔴 I1 기본 선택(첫 카드)으로 CTA → 실 HTTP `POST /trips/{id}/bases` 본문 = `{savedStayId, dateFrom: 여행 시작,
 *    dateTo: 여행 종료}` → 성공하면 h14 로 복귀(`canGoBack` 이면 `back`).
 *  - 🔴 I2 다른 카드를 고르면 CTA 라벨·보내는 숙소가 함께 바뀐다(고른 카드 = 보낸 숙소).
 *  - 🔴 I3 뒤로 갈 곳이 없으면(딥링크) `replace('/trips/{id}/itinerary')`(01b Q4).
 *  - 🔴 I4 실패(500)는 화면 유지 + 인라인 안내 + 다시 누를 수 있다(INV-4).
 *  - 🔴 I5 같은 틱 이중탭 → 요청 1회(★9). 🔴 I6 요청 중 CTA 비활성(AC-12).
 *  - 🔴 I0 여행 기간을 받기 전엔 CTA 비활성(02a D8) · I7 당일치기(start==end)는 지정 불가 사유 + 요청 0(01b Q3).
 *  - 🔴 E1~E3 추천 데이터가 없으면(미전달·후보 0건) 셸·카드·CTA 없이 정직한 안내 + 동작하는 탈출구(01b Q1).
 *
 * ⚠️ 함정(02a §4): ★9 이중탭은 `isPending` 만으론 못 막는다(ref 가드) · ★10 비활성은 요청 0 짝 ·
 *   ★11 라우터 목에 `canGoBack` 필수 · ★12 무데이터 얼굴 · ★13 `준비` 문구 금지 · ★19 게이트는 꼭 푼다.
 *
 * 왜 통합 버킷인가: "고른 카드가 곧 보낸 숙소"와 "요청 본문의 날짜"가 이 화면의 핵심 계약이라, 훅을 목하면
 *   그 본문이 테스트의 *가정*이 된다. 실 axios → MSW 로 나간 본문을 직접 본다.
 *
 * 3동작 뼈대: 준비=가짜 서버 응답·추천 뷰 → 실행=렌더·카드/CTA 누르기 → 단언=나간 요청·라우터 호출·보이는 얼굴.
 */

// 셸이 `<MapView>` 를 마운트하므로 얇은 관찰 목으로 바꾼다(h14 통합 선례).
// eslint-disable-next-line @typescript-eslint/no-require-imports
jest.mock('@/shared/map', () => require('@/test-support/mapViewMock'));

// 생성 클라이언트의 인증 계층이 `@/shared/storage`(expo-secure-store)를 정적으로 문다(선례 동형).
jest.mock('@/shared/storage', () => ({
  saveTokens: jest.fn().mockResolvedValue(undefined),
  getTokens: jest.fn().mockResolvedValue({
    accessToken: 'old-access',
    refreshToken: 'old-refresh',
  }),
  clearTokens: jest.fn().mockResolvedValue(undefined),
  hasStoredToken: jest.fn().mockResolvedValue(true),
}));

// jest.mock 팩토리는 호이스트돼 바깥 변수를 못 본다 — `mock` 접두만 예외. `canGoBack` 은 복귀 분기가 부르므로
// 반드시 넣는다(없으면 `canGoBack is not a function` 거짓 red — ★11).
const mockPush = jest.fn();
const mockBack = jest.fn();
const mockReplace = jest.fn();
const mockCanGoBack = jest.fn();
jest.mock('expo-router', () => ({
  useRouter: () => ({
    push: mockPush,
    back: mockBack,
    replace: mockReplace,
    canGoBack: mockCanGoBack,
  }),
  router: {
    push: mockPush,
    back: mockBack,
    replace: mockReplace,
    canGoBack: mockCanGoBack,
  },
}));

// TRIP-1582 — 인기 숙소 카드·전체 보기는 제휴 시트를 거쳐 브라우저로 연다(실제 열기는 목).
jest.mock('expo-linking', () => ({
  openURL: jest.fn().mockResolvedValue(true),
  canOpenURL: jest.fn().mockResolvedValue(true),
}));

const BASE = 'http://localhost:8080/api/v1';
const TRIP_ID = '80080080-0000-4000-8000-000000000800';

function trip(startDate: string, endDate: string): Trip {
  return {
    tripId: TRIP_ID,
    title: '부산 여행',
    startDate,
    endDate,
    party: 2,
    preferenceSnapshot: {},
    destinations: [{ seq: 1, region: '부산', nights: 2 }],
    status: 'PLANNED',
    createdAt: '2026-08-01T10:00:00.000Z',
    updatedAt: '2026-08-01T10:00:00.000Z',
    baseCount: 0,
    itineraryDayCount: 0,
    // 일정이 없는 여행 — 목록이 싣는 일정 상태 네 칸(TRIP-1677).
    itineraryStatus: null,
    itineraryGenerationState: null,
    itineraryGenerationMode: null,
    itineraryGenerating: false,
  };
}

const HAEUNDAE: StayRecommendCandidate = {
  savedStayId: 'aaaaaaaa-0000-4000-8000-000000000001',
  name: '해운대 그랜드 호텔',
  avgDistanceM: 900,
  maxDistanceM: 1400,
  district: '해운대구',
  priceTier: '중간가',
  price: { amount: 120000, currency: 'KRW' },
  lat: 35.1631,
  lng: 129.1636,
};

const SEOMYEON: StayRecommendCandidate = {
  savedStayId: 'aaaaaaaa-0000-4000-8000-000000000002',
  name: '서면 시티 호텔',
  avgDistanceM: 1200,
  maxDistanceM: 2000,
  district: '부산진구',
  priceTier: '중간가',
  price: { amount: 89000, currency: 'KRW' },
  lat: 35.1578,
  lng: 129.0592,
};

const GWANGALLI: StayRecommendCandidate = {
  savedStayId: 'aaaaaaaa-0000-4000-8000-000000000003',
  name: '광안리 오션뷰',
  avgDistanceM: 1300,
  maxDistanceM: 1800,
  district: '수영구',
  priceTier: '중간가',
  price: { amount: 145000, currency: 'KRW' },
  lat: 35.1532,
  lng: 129.1188,
};

const VIEW: StayRecommendView = {
  summary: '이틀 동선이 해운대·서면 중심이에요',
  center: { lat: 35.157, lng: 129.13 },
  radiusM: 1500,
  routePins: [
    { number: 1, lat: 35.1587, lng: 129.1604 },
    { number: 2, lat: 35.156, lng: 129.145 },
  ],
  candidates: [HAEUNDAE, SEOMYEON, GWANGALLI],
};

/** 테스트가 열어 줄 때까지 응답하지 않는 문(useToggles·useVisitCheck 선례) — "응답 전"을 신호로(★19). */
function createGate() {
  let release!: () => void;
  const opened = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { opened, release };
}

/** 나간 거점 지정 요청 본문 — 도착 순서대로. */
let postBodies: AssignBaseRequest[] = [];

function assigned(body: AssignBaseRequest): BaseAssignment {
  return {
    baseAssignmentId: 'bbbbbbbb-0000-4000-8000-000000000001',
    savedStayId: body.savedStayId,
    dateFrom: body.dateFrom,
    dateTo: body.dateTo,
  };
}

/** 여행 GET(기본 2박 06-10~06-12) + 거점 POST(기본 201). 케이스가 필요한 쪽만 덮어쓴다. */
function useServer(
  options: {
    trip?: Trip | Response;
    tripGate?: Promise<void>;
    post?: (body: AssignBaseRequest, nth: number) => Promise<Response>;
  } = {}
) {
  server.use(
    http.get(`${BASE}/trips/:tripId`, async () => {
      if (options.tripGate) await options.tripGate;
      if (options.trip instanceof Response) return options.trip;
      return HttpResponse.json(
        options.trip ?? trip('2026-06-10', '2026-06-12')
      );
    }),
    // TRIP-1749 — 이 화면은 거점 조회를 켜지 않아 캐시가 비어 있다. 지정은 교체를 계획하려고 지금 배정을 먼저 받아 온다.
    http.get(`${BASE}/trips/:tripId/bases`, () => HttpResponse.json([])),
    http.post(`${BASE}/trips/:tripId/bases`, async ({ request }) => {
      const body = (await request.json()) as AssignBaseRequest;
      postBodies.push(body);
      if (options.post) return options.post(body, postBodies.length);
      return HttpResponse.json(assigned(body), { status: 201 });
    })
  );
}

beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));

beforeEach(() => {
  postBodies = [];
  mockPush.mockClear();
  mockBack.mockClear();
  mockReplace.mockClear();
  mockCanGoBack.mockClear();
  mockCanGoBack.mockReturnValue(true);
  setAccessToken('valid-access');
});

afterEach(() => {
  server.resetHandlers();
  clearAccessToken();
});
// TRIP-1754 — 토스트 슬롯은 모듈 싱글턴이라 앞 테스트의 토스트가 샌다. 파일 최상위에서 비운다(describe 안이면 샌다).
afterEach(resetToast);

afterAll(() => server.close());

/** `retry:false`·`gcTime:0` — 실패 즉시, 잔존 타이머 방지(h14 선례). */
function renderPage(recommendations?: StayRecommendView) {
  const client = newTestQueryClient({ gcTime: 0 });
  function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
  }
  return render(
    <StayRecommendPage tripId={TRIP_ID} recommendations={recommendations} />,
    { wrapper: Wrapper }
  );
}

/** CTA 를 찾고, 여행 기간을 받아 활성화될 때까지 기다린다. */
async function readyCta() {
  const cta = await screen.findByTestId('sheet-cta-button-0');
  await waitFor(() => expect(cta).toBeEnabled());
  return cta;
}

describe('🔴 I0 · 02a D8 — 여행 기간을 받기 전엔 CTA 비활성', () => {
  it('trip GET 대기 중 CTA disabled → 응답 후 enabled', async () => {
    // 준비 — 여행 응답을 문으로 붙잡는다.
    const gate = createGate();
    useServer({ tripGate: gate.opened });
    renderPage(VIEW);

    // 단언 ① — 기간을 모르면 요청을 만들 수 없다 → 비활성.
    const cta = await screen.findByTestId('sheet-cta-button-0');
    expect(cta).toBeDisabled();

    // 실행 — 문을 연다(★19 — 붙잡은 응답은 반드시 푼다).
    gate.release();

    // 단언 ② — 기간을 받으면 활성.
    await waitFor(() => expect(cta).toBeEnabled());
  });
});

describe('🔴 I1 · AC-11 완료조건 — 기본 선택으로 거점 지정 → h14 복귀', () => {
  it('요청 본문 {첫 카드 savedStayId, 여행 시작, 여행 종료} · 성공 후 back 1회', async () => {
    useServer();
    renderPage(VIEW);

    // 기본 선택 = 첫 카드(라벨이 증명한다).
    const cta = await readyCta();
    expect(cta).toHaveTextContent('해운대 그랜드 호텔을 거점으로');

    // 실행
    fireEvent.press(cta);

    // 단언 — h14 로 돌아왔다(정상 진입은 h14 에서 push 라 back 이 주 경로).
    await waitFor(() => expect(mockBack).toHaveBeenCalledTimes(1));
    expect(mockReplace).not.toHaveBeenCalled();
    // 나간 요청 — 고른 숙소 + 여행 전체 기간(체크아웃 배타, 01b Q3).
    expect(postBodies).toEqual([
      {
        savedStayId: HAEUNDAE.savedStayId,
        dateFrom: '2026-06-10',
        dateTo: '2026-06-12',
      },
    ]);
  });
});

describe('🔴 I2 · AC-4·11 — 다른 카드를 고르면 라벨과 보내는 숙소가 함께 바뀐다', () => {
  it('card-1 press → CTA "서면 시티 호텔을 거점으로" → 본문 savedStayId = 서면', async () => {
    useServer();
    renderPage(VIEW);
    await readyCta();

    // 실행 ① — 두 번째 카드를 고른다.
    fireEvent.press(screen.getByTestId('stay-recommend-card-1'));

    // 단언 ① — 선택 표식과 라벨이 따라왔다.
    expect(screen.getByTestId('stay-recommend-card-1')).toBeSelected();
    expect(screen.getByTestId('sheet-cta-button-0')).toHaveTextContent(
      '서면 시티 호텔을 거점으로'
    );

    // 실행 ② — 지정.
    fireEvent.press(screen.getByTestId('sheet-cta-button-0'));

    // 단언 ② — 고른 카드 = 보낸 숙소.
    await waitFor(() => expect(mockBack).toHaveBeenCalledTimes(1));
    expect(postBodies).toHaveLength(1);
    expect(postBodies[0].savedStayId).toBe(SEOMYEON.savedStayId);
  });
});

describe('🔴 I3 · 01b Q4 — 뒤로 갈 곳이 없으면 h14 로 replace', () => {
  it('canGoBack=false → replace("/trips/{id}/itinerary") 1회 · back 0', async () => {
    mockCanGoBack.mockReturnValue(false);
    useServer();
    renderPage(VIEW);

    fireEvent.press(await readyCta());

    await waitFor(() =>
      expect(mockReplace).toHaveBeenCalledWith(`/trips/${TRIP_ID}/itinerary`)
    );
    expect(mockReplace).toHaveBeenCalledTimes(1);
    expect(mockBack).not.toHaveBeenCalled();
  });
});

describe('🔴 I4 · AC-11 짝 · INV-4 — 실패는 화면 유지 + 안내 + 재시도 가능', () => {
  it('1회차 500 → 안내·이동 0·CTA 재활성 → 재press 로 2회차 201 → back', async () => {
    // 준비 — 첫 요청만 실패.
    useServer({
      post: async (body, nth) =>
        nth === 1
          ? HttpResponse.json({ message: 'boom' }, { status: 500 })
          : HttpResponse.json(assigned(body), { status: 201 }),
    });
    renderPage(VIEW);

    // 실행 ① — 첫 시도.
    fireEvent.press(await readyCta());

    // 단언 ① — 침묵하지 않는다: 인라인 안내가 뜨고, 화면을 떠나지 않았다.
    expect(
      await screen.findByTestId('stay-recommend-notice')
    ).toBeOnTheScreen();
    expect(mockBack).not.toHaveBeenCalled();
    expect(mockReplace).not.toHaveBeenCalled();
    expect(postBodies).toHaveLength(1);

    // 실행 ② — 다시 누를 수 있어야 한다(이중탭 가드가 실패 때 풀려야 한다, ★9).
    const cta = await readyCta();
    fireEvent.press(cta);

    // 단언 ② — 두 번째 요청이 나갔고 성공해 복귀했다.
    await waitFor(() => expect(mockBack).toHaveBeenCalledTimes(1));
    expect(postBodies).toHaveLength(2);
  });
});

describe('🔴 I5 · AC-11 — 같은 틱 이중탭은 요청 1회 (★9)', () => {
  it('CTA 를 연달아 두 번 눌러도 POST 는 한 번 · back 한 번', async () => {
    useServer();
    renderPage(VIEW);
    const cta = await readyCta();

    // 실행 — 연달아 두 번 press. ⚠️ fireEvent 는 press 마다 act 로 리렌더를 끝내므로 두 번째 press 때 CTA 는
    // 이미 isPending 으로 비활성이다 — 이 it 은 "비활성이 press 를 막는다"를 보고, ref 가드는 I5b 가 본다.
    fireEvent.press(cta);
    fireEvent.press(cta);

    // 단언
    await waitFor(() => expect(mockBack).toHaveBeenCalledTimes(1));
    expect(postBodies).toHaveLength(1);
  });
});

/**
 * CTA 의 실제 `onPress` 핸들러를 찾는다. `getByTestId` 는 host 노드를 주는데 host 엔 `onPress` 가 없다 —
 * 위로 올라가 `onPress` 를 가진 첫 조상(Pressable 합성 노드)을 쓴다.
 */
function ctaOnPress(): () => void {
  let node: { props: Record<string, unknown>; parent: unknown } | null =
    screen.getByTestId('sheet-cta-button-0') as unknown as {
      props: Record<string, unknown>;
      parent: unknown;
    };
  while (node && typeof node.props.onPress !== 'function') {
    node = node.parent as typeof node;
  }
  if (!node) throw new Error('CTA onPress 를 찾지 못했다');
  return node.props.onPress as () => void;
}

describe('🔴 I5b · AC-11 — 리렌더 없는 같은 틱 이중 호출도 요청 1회 (★9 · 5-b 후속 경고-1)', () => {
  it('한 act 안에서 CTA onPress 를 두 번 불러도 POST 는 한 번 · back 한 번', async () => {
    // 왜 I5 와 따로 있나: `fireEvent.press` 는 호출마다 act 로 감싸 두 press 사이에 리렌더가 끝난다.
    // 그래서 I5 는 `disabled={isPending}` 만으로도 통과한다(ref 가드를 지워도 green — 03b 경고-1 실측).
    // 실기기에서 두 터치가 한 프레임에 들어오는 경우는 리렌더 전이다 — 그걸 막는 것은 in-flight ref 뿐이다.
    useServer();
    renderPage(VIEW);
    await readyCta();
    const onPress = ctaOnPress();

    // 실행 — 한 act 안에서 두 번. 사이에 리렌더가 없으니 두 호출 모두 같은 렌더의 핸들러·isPending 을 본다.
    act(() => {
      onPress();
      onPress();
    });

    // 단언
    await waitFor(() => expect(mockBack).toHaveBeenCalledTimes(1));
    expect(postBodies).toHaveLength(1);
  });
});

describe('🔴 I6 · AC-12 — 지정 요청 중엔 CTA 비활성', () => {
  it('POST 대기 중 disabled → 응답 후 back', async () => {
    // 준비 — 거점 응답을 문으로 붙잡는다.
    const gate = createGate();
    useServer({
      post: async (body) => {
        await gate.opened;
        return HttpResponse.json(assigned(body), { status: 201 });
      },
    });
    renderPage(VIEW);

    // 실행 ① — 지정 시작.
    fireEvent.press(await readyCta());

    // 단언 ① — 요청이 나갔고, 끝나기 전까지 CTA 는 잠겨 있다.
    await waitFor(() => expect(postBodies).toHaveLength(1));
    await waitFor(() =>
      expect(screen.getByTestId('sheet-cta-button-0')).toBeDisabled()
    );

    // 실행 ② — 문을 연다(★19).
    gate.release();

    // 단언 ② — 성공 후 복귀.
    await waitFor(() => expect(mockBack).toHaveBeenCalledTimes(1));
  });
});

describe('🔴 I7 · 01b Q3 — 당일치기(시작=종료)는 거점 지정 불가: 사유 + 요청 0 (★10)', () => {
  it('CTA disabled · 안내 표시 · 눌러도 POST 0', async () => {
    useServer({ trip: trip('2026-06-10', '2026-06-10') });
    renderPage(VIEW);

    // 여행을 받은 뒤의 상태를 본다(안내가 곧 "기간을 받았다"의 신호).
    expect(
      await screen.findByTestId('stay-recommend-notice')
    ).toBeOnTheScreen();
    const cta = screen.getByTestId('sheet-cta-button-0');
    expect(cta).toBeDisabled();

    fireEvent.press(cta);

    expect(postBodies).toHaveLength(0);
    expect(mockBack).not.toHaveBeenCalled();
  });
});

describe('🔴 I8 · AC-6 — 셸 뒤로 · 다른 숙소 둘러보기', () => {
  it('back press → back 1회 / 링크 press → push("/stays") 1회', async () => {
    useServer();
    renderPage(VIEW);
    await readyCta();

    fireEvent.press(screen.getByTestId('sheet-daychip-back'));
    expect(mockBack).toHaveBeenCalledTimes(1);

    fireEvent.press(screen.getByTestId('stay-recommend-browse'));
    expect(mockPush).toHaveBeenCalledTimes(1);
    expect(mockPush).toHaveBeenCalledWith('/stays');
  });
});

/** 무데이터 얼굴 공통 단언 — 셸·카드·CTA 없음, 정직한 제목, `준비` 문구 0(★12·★13). */
async function expectEmptyFace() {
  const face = await screen.findByTestId('stay-recommend-empty');
  expect(face).toBeOnTheScreen();
  expect(
    screen.getByText('지금은 동선 기준 추천을 보여 드릴 수 없어요')
  ).toBeOnTheScreen();
  // 가짜 추천·동작 안 하는 CTA 가 새지 않는다.
  expect(screen.queryByTestId('map-sheet-shell-root')).toBeNull();
  expect(screen.queryAllByTestId(/^stay-recommend-card-\d+$/)).toHaveLength(0);
  expect(screen.queryByTestId('sheet-cta-button-0')).toBeNull();
  // TRIP-939 — '준비 중' 류 문구 금지.
  expect(screen.queryAllByText(/준비/)).toHaveLength(0);
  // 탈출구 둘이 실재한다.
  expect(screen.getByTestId('stay-recommend-empty-back')).toBeOnTheScreen();
  expect(screen.getByTestId('stay-recommend-empty-browse')).toBeOnTheScreen();
}

describe('🔴 E1·E2 · AC-10 — 추천 데이터가 없으면 정직한 안내 얼굴 (★12)', () => {
  it('E1 recommendations 미전달(라우트 모양) → 안내 얼굴', async () => {
    useServer();
    renderPage();

    await expectEmptyFace();
  });

  it('E2 후보 0건 → 같은 안내 얼굴(첫 카드 접근·"undefined를 거점으로" 누수 차단)', async () => {
    useServer();
    renderPage({ ...VIEW, candidates: [] });

    await expectEmptyFace();
  });
});

describe('🔴 E3 · AC-10 — 안내 얼굴의 탈출구가 실제로 동작한다', () => {
  it('둘러보기 → push("/stays")', async () => {
    useServer();
    renderPage();

    fireEvent.press(await screen.findByTestId('stay-recommend-empty-browse'));

    expect(mockPush).toHaveBeenCalledTimes(1);
    expect(mockPush).toHaveBeenCalledWith('/stays');
  });

  it('뒤로(canGoBack=true) → back 1회', async () => {
    useServer();
    renderPage();

    fireEvent.press(await screen.findByTestId('stay-recommend-empty-back'));

    expect(mockBack).toHaveBeenCalledTimes(1);
    expect(mockReplace).not.toHaveBeenCalled();
  });

  it('뒤로(canGoBack=false, 딥링크) → replace("/trips/{id}/itinerary")', async () => {
    mockCanGoBack.mockReturnValue(false);
    useServer();
    renderPage();

    fireEvent.press(await screen.findByTestId('stay-recommend-empty-back'));

    expect(mockReplace).toHaveBeenCalledWith(`/trips/${TRIP_ID}/itinerary`);
    expect(mockBack).not.toHaveBeenCalled();
  });
});

// TRIP-1582 — 추천이 비면 이 여행 목적지의 인기 숙소를 대신 보인다(Figma 5066:4325). 인기 숙소도 없으면 지금 안내 + 전체 보기.
describe('TRIP-1582 · 빈 추천 → 인기 숙소', () => {
  const CURATED: CuratedStay = {
    rank: 1,
    stayId: 'TRIPCOM:123',
    name: '해운대 오션 호텔',
    address: null,
    imageUrl: 'https://ak-d.tripcdn.com/images/a.jpg',
  };
  const NOTICE =
    '이번 동선 기준 추천은 아직 없어요 · 대신 인기 숙소를 보여 드려요';
  const mockOpenURL = Linking.openURL as jest.Mock;
  let curatedQueries: string[] = [];

  function serveCurated(items: CuratedStay[]): void {
    server.use(
      http.get(`${BASE}/stays/curated`, ({ request }) => {
        curatedQueries.push(new URL(request.url).search);
        return HttpResponse.json({ city: '부산', items });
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
  });

  it('목적지 지역 코드로 묻고, 안내 문구를 바꿔 인기 숙소 줄·전체 보기를 보인다 · 카드는 여행 맥락을 실어 연다', async () => {
    useServer({
      trip: {
        ...trip('2026-06-10', '2026-06-12'),
        destinations: [{ seq: 1, region: '부산', nights: 2, regionCode: '26' }],
      },
    });
    serveCurated([CURATED]);
    renderPage();

    expect(
      await screen.findByTestId('curated-stay-card-123')
    ).toBeOnTheScreen();
    // TRIP-1603 — 부산(26)은 짧은 도시 이름을 알아 city 로 묻는다(운영 서버는 regionCode 를 못 받는다).
    expect(curatedQueries).toEqual([`?city=${encodeURIComponent('부산')}`]);
    expect(screen.getByText(NOTICE)).toBeOnTheScreen();
    expect(screen.getByText('인기 숙소')).toBeOnTheScreen();
    expect(
      screen.queryByText('지금은 동선 기준 추천을 보여 드릴 수 없어요')
    ).toBeNull();
    expect(screen.getByTestId('curated-stay-browse-all')).toBeOnTheScreen();
    // 탈출구(뒤로)는 남는다.
    fireEvent.press(screen.getByTestId('stay-recommend-empty-back'));
    expect(mockBack).toHaveBeenCalledTimes(1);

    fireEvent.press(screen.getByTestId('curated-stay-card-123'));
    await screen.findByTestId('stay-ota-sheet');
    fireEvent.press(screen.getByTestId('stay-ota-confirm'));
    await waitFor(() =>
      expect(mockOpenURL).toHaveBeenCalledWith(
        `${BASE}/stays/TRIPCOM%3A123/outbound?checkin=2026-06-10&checkout=2026-06-12&adults=2&src=itinerary`
      )
    );
  });

  it('지역 코드가 없으면 이름(city)으로 묻고, 비면 지금의 안내 그대로 + 전체 보기만(지역 이름으로 연다)', async () => {
    useServer();
    serveCurated([]);
    renderPage();

    await waitFor(() => expect(curatedQueries).toHaveLength(1));
    expect(curatedQueries[0]).toBe(`?city=${encodeURIComponent('부산')}`);
    await expectEmptyFace();
    expect(screen.queryByText(NOTICE)).toBeNull();
    expect(screen.queryByTestId('curated-stay-card-123')).toBeNull();

    fireEvent.press(screen.getByTestId('curated-stay-browse-all'));
    await screen.findByTestId('stay-ota-sheet');
    fireEvent.press(screen.getByTestId('stay-ota-confirm'));
    await waitFor(() =>
      expect(mockOpenURL).toHaveBeenCalledWith(
        `${BASE}/stays/browse/outbound?region=${encodeURIComponent('부산')}&checkin=2026-06-10&checkout=2026-06-12&adults=2&src=itinerary`
      )
    );
  });

  it('추천이 있으면 인기 숙소를 묻지 않고 전체 보기도 없다(회귀 없음)', async () => {
    useServer();
    serveCurated([CURATED]);
    renderPage(VIEW);

    await readyCta();
    expect(curatedQueries).toHaveLength(0);
    expect(screen.queryByTestId('curated-stay-browse-all')).toBeNull();
  });
});

describe('🔴 I9 · TRIP-1749 결정 3 · INV-4 — 여행 기간을 못 받으면 CTA 가 꺼진 이유를 말한다', () => {
  it('trip GET 500 → 안내 「여행 기간을 불러오지 못했어요…」 · CTA 비활성 · POST 0', async () => {
    // 준비 — 여행 조회가 서버 오류로 끝난다(기간을 모른다).
    useServer({ trip: new HttpResponse(null, { status: 500 }) });
    renderPage(VIEW);

    // 단언 — 꺼진 CTA 만 보이면 위반이다. 이유가 한 줄로 보인다.
    expect(
      await screen.findByTestId('stay-recommend-notice')
    ).toHaveTextContent(
      '여행 기간을 불러오지 못했어요. 돌아가서 다시 열어 주세요.'
    );
    const cta = screen.getByTestId('sheet-cta-button-0');
    expect(cta).toBeDisabled();
    fireEvent.press(cta);
    expect(postBodies).toEqual([]);
  });
});

/**
 * TRIP-1754 · 저장 숙소 조회가 **실패했는데 인기 숙소 하트가 "안 담김"으로 보이는** 문제(INV-4) — 실제 500 응답으로 잰다.
 * 이 화면에서 저장 하트가 그려지는 곳은 **추천이 없을 때의 인기 숙소 줄**뿐이다(추천이 있으면 하트가 없다).
 *
 *  - **SR1** 추천 없음 얼굴 + 인기 숙소 + `GET /saved-stays` 500 → 토스트(문구·오류 아이콘) · 인기 숙소 하트가 눌린다.
 *  - **SR2** 추천이 **있는** 얼굴 + 저장 숙소 500(실제로 실패했음을 요청 수로 확인) → 하트가 없으니 토스트 없음.
 *  - **SR3** 추천 없음 + 저장 숙소 성공이면 토스트 없음.
 */
describe('TRIP-1754 · 저장 숙소 조회 실패 — 토스트 · 인기 숙소 하트', () => {
  const TOAST = 'saved-list-load-error';
  const TOAST_TEXT = '저장 목록을 불러오지 못했어요';
  const CURATED_STAY: CuratedStay = {
    rank: 1,
    stayId: 'TRIPCOM:123',
    name: '해운대 오션 호텔',
    address: null,
    imageUrl: 'https://ak-d.tripcdn.com/images/a.jpg',
  };
  let savedGets = 0;

  function serve(saved: 'ok' | 500): void {
    savedGets = 0;
    server.use(
      http.get(`${BASE}/stays/curated`, () =>
        HttpResponse.json({ city: '부산', items: [CURATED_STAY] })
      ),
      http.get(`${BASE}/me/settings`, () =>
        HttpResponse.json({ affiliateNoticeDismissed: false })
      ),
      http.get(`${BASE}/saved-stays`, () => {
        savedGets += 1;
        return saved === 500
          ? HttpResponse.json(
              { error: { code: 'INTERNAL', message: '서버 오류' } },
              { status: 500 }
            )
          : HttpResponse.json([]);
      })
    );
  }
  function renderWithToast(recommendations?: StayRecommendView) {
    const client = newTestQueryClient({ gcTime: 0 });
    function Wrapper({ children }: { children: ReactNode }) {
      return (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      );
    }
    return render(
      <WithToastHost>
        <StayRecommendPage tripId={TRIP_ID} recommendations={recommendations} />
      </WithToastHost>,
      { wrapper: Wrapper }
    );
  }
  async function pause(ms = 100): Promise<void> {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, ms));
    });
  }

  it('SR1 추천 없음 + 저장 숙소 500 → 토스트 · 인기 숙소 하트는 눌린다(비활성 아님)', async () => {
    // 준비
    useServer();
    serve(500);

    // 실행
    renderWithToast();
    await screen.findByTestId('curated-stay-card-123');
    const toast = await screen.findByTestId(TOAST);

    // 단언
    expect(within(toast).getByText(TOAST_TEXT)).toBeOnTheScreen();
    expect(screen.getByTestId(`${TOAST}-error-icon`)).toBeOnTheScreen();
    expect(screen.getByTestId('curated-stay-heart-123')).not.toBeDisabled();
  });

  it('SR2 추천이 있는 얼굴은 하트가 없으니 저장 숙소가 500 이어도 토스트가 없다', async () => {
    // 준비
    useServer();
    serve(500);

    // 실행
    renderWithToast(VIEW);
    await readyCta();
    await waitFor(() => expect(savedGets).toBeGreaterThanOrEqual(1));
    await pause();

    // 단언 — 긍정 앵커: 추천 얼굴이 떴고 저장 목록은 실제로 실패했다. 그래도 토스트는 없다.
    expect(screen.queryByTestId('curated-stay-heart-123')).toBeNull();
    expect(screen.queryByTestId(TOAST)).toBeNull();
  });

  it('SR3 추천 없음 + 저장 숙소 성공이면 토스트가 없다', async () => {
    // 준비
    useServer();
    serve('ok');

    // 실행
    renderWithToast();
    await screen.findByTestId('curated-stay-card-123');
    await waitFor(() => expect(savedGets).toBeGreaterThanOrEqual(1));
    await pause();

    // 단언 — (앞 테스트의 토스트가 샌 거라면 여기서 red 로 드러난다: 파일 최상위 afterEach 가 비운다.)
    expect(screen.queryByTestId(TOAST)).toBeNull();
  });

  // 5-b 후 심판 보강(03b W1·W2) — SR1~SR3 는 "새 마운트 + 첫 응답이 곧바로 500"이라 훅의 두 표식(`loadFailed` 모름 ·
  // `loadFailureConfirmed` 확정)이 같은 값이다. 둘이 갈리는 구간(실패 캐시 위 재마운트의 응답 대기)과 effect 의존 배열(1회)은 아래가 문다.
  it('SR4 실패 캐시 위에 다시 열면 — 재조회 중엔 토스트 없음 · 실패로 굳으면 1회 · 그 뒤 재조회엔 다시 안 뜬다', async () => {
    // 준비 — 저장 숙소 응답 큐: ① 500 ② 문 뒤에서 500 ③ 500. 캐시가 남는 클라이언트로 두 번 그린다.
    useServer();
    serve('ok');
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
          <StayRecommendPage tripId={TRIP_ID} />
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
      await screen.findByTestId('curated-stay-card-123');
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
