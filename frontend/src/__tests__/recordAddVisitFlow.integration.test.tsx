import type { ReactNode } from 'react';
import { delay, http, HttpResponse } from 'msw';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react-native';
import { router } from 'expo-router';

import { server } from '@/mocks/server';
import {
  getGetTripsTripIdItineraryQueryKey,
  getGetTripsTripIdQueryKey,
} from '@/shared/api/index.hooks';
import { clearAccessToken, setAccessToken } from '@/shared/api/tokenManager';
import type { Place } from '@/shared/api/index.schemas';
import { RecordAddVisitPage } from '@/pages/record/record-add-visit';
import { TripRecordsPage } from '@/pages/record/trip-records';
import { coverFor } from '@/test-support/placeCoverFixtures';
import { expectTypeOnePhotoDelivered } from '@/test-support/poiPhotoProbe';
import {
  recordsHandler,
  summaryHandler,
} from '@/test-support/tripRecordsFixtures';
import { newTestQueryClient } from '@/test-support/queryRender';

/**
 * 🔴 TRIP-1072 · AC-5~12·AC-14 — j01 [방문 추가] 장소 피커(즉석 방문 = 계획에 없던 곳의 도착 기록).
 *
 * 무엇을 보장하나(심판 대상 = 실제로 나간 요청 + 보이는 트리):
 *  - AC-5  후보는 `GET /places` 결과만, 여행 목적지로 좁힌다(1곳 region · 2곳+ 병합 · 0곳/실패 region 없음),
 *          여행 조회 전엔 장소 조회를 켜지 않는다.
 *  - AC-6  검색어는 서버 `q` 로 다시 묻고, 성공 0건이면 빈 안내.
 *  - AC-7·8 고르면 `POST /visits` 가 `{slotKey:null, poiId, source:'MANUAL'}` 로 정확히 1회(계획에 있는 곳이어도
 *          slotKey 를 추측해 싣지 않는다), 성공 뒤 뒤로가기 1회.
 *  - AC-9  진행 중엔 같은 곳·다른 곳 모두 두 번째 POST 가 없다(01b E7).
 *  - AC-10 404·네트워크 실패면 오류 안내 + 머묾 + j01 캐시에 낙관 카드 없음, 다시 누르면 재시도된다.
 *  - AC-11·12 j01 과 같은 (tripId, day) 캐시를 봐서 재조회 없이 카드가 늘고, 제목은 poiId 가 아니라 고른 이름.
 *  - AC-14 검색칸이 바텀시트 안에 있는지·지도가 시트 아래서 손가락으로 움직이는지(TRIP-1204)는 통과형 목 위라 jest 가 못 본다 —
 *    기능 지도 add-visit `av-search-keyboard`·`av-map-pan` 으로 옮겼다(실화면 QA).
 *
 * ★ 하니스 — 실제 앱은 j01 이 스택에 마운트된 채 피커가 위에 뜬다. 테스트 클라이언트는 gcTime 0 이라 관찰자
 *   없는 캐시는 다음 틱에 지워지므로, 두 화면을 한 트리·한 QueryClient 로 함께 그린다. 클라이언트를 wrapper
 *   밖에서 만들어야 rerender(피커 재마운트) 뒤에도 같은 캐시가 남는다.
 */

// TRIP-1157: 배럴이 idSet·stringValue·installId 도 재수출한다 — 통째로 갈아끼우면 그 함수들이 지워지므로 실물을 펼친 뒤 토큰 함수만 덮는다.
jest.mock('@/shared/storage', () => ({
  ...jest.requireActual('@/shared/storage'),
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  ...require('@/test-support/storageMock'),
}));

// router 와 useRouter() 가 같은 jest.fn(공용 목 기록장)에 기록된다 — 구현이 어느 쪽을 써도 관측된다. canGoBack 은 true
// (back 을 canGoBack 으로 감싸는 구현도 back 호출이 관측되게).
jest.mock('expo-router', () =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('@/test-support/expoRouterMock').createExpoRouterMock({
    useRouter: ['push', 'replace', 'back', 'canGoBack'],
    router: ['push', 'replace', 'back', 'canGoBack'],
  })
);

// j01 이 마운트에 위치 권한을 조회한다 — 허용으로 두어 일반 모드.
jest.mock('expo-location', () => ({
  getForegroundPermissionsAsync: () => Promise.resolve({ granted: true }),
}));

// eslint-disable-next-line @typescript-eslint/no-require-imports
jest.mock('@/shared/map', () => require('@/test-support/mapViewMock'));

const BASE = 'http://localhost:8080/api/v1';
const TRIP_ID = 't1';
const DAY = '2026-08-20';
const ERROR_COPY = '방문을 기록하지 못했어요. 다시 시도해 주세요.';
const EMPTY_COPY = '검색 결과가 없어요';

const pickId = (poiId: string) => `record-add-visit-pick-${poiId}`;
const rowId = (poiId: string) => `record-add-visit-row-${poiId}`;
const cardId = (visitCheckId: string) =>
  `record-trip-visit-card-${visitCheckId}`;

function makePlace(
  poiId: string,
  nameKo: string,
  category: Place['category'],
  region: string
): Place {
  return {
    poiId,
    nameKo,
    category,
    lat: 35.1587,
    lng: 129.1604,
    region,
    openingHours: null,
    imageUrl: null,
    tags: [],
    savedCount: 0,
    dataStatus: 'ACTIVE',
  };
}

/** p1 은 그날 계획 슬롯에도 있다(AC-8). p2 '해운대…' 만 이름에 '해' 가 든다(AC-6). g1 은 경주(AC-5 병합). */
const PLACES: Place[] = [
  makePlace('p1', '감천문화마을', '명소', '부산'),
  makePlace('p2', '해운대 해수욕장', '야경', '부산'),
  {
    ...makePlace('p3', '전포 카페거리', '카페', '부산'),
    imageUrl: 'https://example.com/jeonpo.jpg',
    imageLicense: 'TYPE1',
  },
  makePlace('g1', '불국사', '명소', '경주'),
];

function tripJson(
  destinations: {
    seq: number;
    region: string;
    nights: number;
    regionCode?: string;
  }[]
) {
  return {
    tripId: TRIP_ID,
    title: '부산',
    startDate: DAY,
    endDate: '2026-08-22',
    party: 2,
    preferenceSnapshot: {},
    destinations,
    status: 'IN_PROGRESS',
    createdAt: '2026-08-01T00:00:00Z',
    updatedAt: '2026-08-01T00:00:00Z',
  };
}

function itinerary() {
  return {
    itineraryId: 'it1',
    tripId: TRIP_ID,
    status: 'CONFIRMED',
    solveMode: 'FULL',
    generationMode: 'AI',
    isFallback: false,
    generationState: 'COMPLETE',
    days: [
      {
        date: DAY,
        slots: [
          {
            poiId: 'p1',
            nameKo: '감천문화마을',
            startAt: '10:00:00',
            endAt: '11:00:00',
            isFixed: false,
            endsNextDay: false,
            hasViolation: false,
            tags: [] as string[],
          },
        ],
      },
    ],
  };
}

/** 서버가 만든 즉석 방문 레코드(도착·미완료, slotKey 없음). */
function createdVisit(visitCheckId: string, poiId: string) {
  return {
    visitCheckId,
    slotKey: null,
    poiId,
    arrivedAt: `${DAY}T05:20:00Z`,
    completedAt: null,
    skippedAt: null,
    source: 'MANUAL',
    spontaneous: true,
    updatedAt: `${DAY}T05:20:00Z`,
  };
}

/** 그날 이미 있던 완료 방문(계획 p1). */
function completedVisit() {
  return {
    visitCheckId: 'v-a',
    slotKey: `${DAY}#p1`,
    poiId: 'p1',
    arrivedAt: `${DAY}T01:00:00Z`,
    completedAt: `${DAY}T02:00:00Z`,
    skippedAt: null,
    source: 'MANUAL',
    spontaneous: false,
    updatedAt: `${DAY}T02:00:00Z`,
  };
}

type PostBody = { slotKey?: string | null; poiId: string; source: string };

let observed: { method: string; url: string }[] = [];
let postBodies: PostBody[] = [];
let visitsOfDay: ReturnType<typeof completedVisit>[] = [];
let createdCount = 0;

/** POST 응답 방식 — 기본은 성공(201 + 새 레코드). 테스트가 실패·붙잡기로 바꾼다. */
let respondPost: (body: PostBody) => Response | Promise<Response>;

function succeed(body: PostBody): Response {
  createdCount += 1;
  return HttpResponse.json(createdVisit(`v-new-${createdCount}`, body.poiId), {
    status: 201,
  });
}

function hitsOf(method: string, pathname: string) {
  return observed.filter(
    (hit) => hit.method === method && new URL(hit.url).pathname === pathname
  );
}

const placeHits = () => hitsOf('GET', '/api/v1/places');
const postHits = () => hitsOf('POST', `/api/v1/trips/${TRIP_ID}/visits`);
const dayVisitHits = () =>
  hitsOf('GET', `/api/v1/trips/${TRIP_ID}/visits/days/${DAY}`);
const regionsOf = (hits: { url: string }[]) =>
  hits.map((hit) => new URL(hit.url).searchParams.get('region'));
/** TRIP-1563 — 무작위 시드는 d04 만 쓴다. 이 화면의 후보 조회에는 order·seed 키가 아예 없다. */
const randomKeysOf = (hits: { url: string }[]) =>
  hits.filter((hit) => {
    const query = new URL(hit.url).searchParams;
    return query.has('order') || query.has('seed');
  });

/** 그 서버처럼 region·category·q 로 거르는 장소 핸들러. */
function placesHandler() {
  return http.get(`${BASE}/places`, ({ request }) => {
    const url = new URL(request.url);
    const region = url.searchParams.get('region');
    const category = url.searchParams.get('category');
    const q = url.searchParams.get('q');
    let result = PLACES;
    if (region !== null) result = result.filter((p) => p.region === region);
    if (category !== null)
      result = result.filter((p) => p.category === category);
    if (q) result = result.filter((p) => p.nameKo.includes(q));
    return HttpResponse.json({ items: result, nextCursor: null });
  });
}

beforeAll(() => {
  server.listen({ onUnhandledRequest: 'warn' });
  server.events.on('request:start', ({ request }) => {
    observed.push({ method: request.method, url: request.url });
  });
});

beforeEach(() => {
  observed = [];
  postBodies = [];
  visitsOfDay = [];
  createdCount = 0;
  respondPost = succeed;
  setAccessToken('a');

  server.use(
    http.get(`${BASE}/trips/:tripId`, () =>
      HttpResponse.json(tripJson([{ seq: 1, region: '부산', nights: 2 }]))
    ),
    http.get(`${BASE}/trips/:tripId/itinerary`, () =>
      HttpResponse.json(itinerary())
    ),
    placesHandler(),
    http.get(`${BASE}/trips/:tripId/visits/days/:day`, () =>
      HttpResponse.json({ visits: visitsOfDay })
    ),
    http.get(`${BASE}/trips/:tripId/bases`, () => HttpResponse.json([])),
    http.get(`${BASE}/saved-stays`, () => HttpResponse.json([])),
    http.get(`${BASE}/trips/:tripId/visits/:visitCheckId/photos`, () =>
      HttpResponse.json({ items: [], count: 0 })
    ),
    // TRIP-1415 — 방문 카드가 서버 메모(records)를 조회한다(기본 실적 0건).
    recordsHandler(),
    // TRIP-1557 — j01 하단 바 요약 칸의 조회(기본 여행 중 ready:false).
    summaryHandler(),
    http.post(`${BASE}/trips/:tripId/visits`, async ({ request }) => {
      const body = (await request.json()) as PostBody;
      postBodies.push(body);
      return respondPost(body);
    })
  );
});

afterEach(() => {
  server.resetHandlers();
  clearAccessToken();
  jest.mocked(router.back).mockClear();
});

afterAll(() => server.close());

function makeClient(): QueryClient {
  return newTestQueryClient({ gcTime: 0 });
}

function wrapperFor(client: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
  };
}

/** 피커만 그린다(후보 행이 뜰 때까지). */
async function renderPicker(): Promise<void> {
  render(<RecordAddVisitPage tripId={TRIP_ID} day={DAY} />, {
    wrapper: wrapperFor(makeClient()),
  });
  await screen.findByTestId(rowId('p1'));
}

/** j01(스택 아래) + 피커(위)를 한 캐시로 그린다. */
function Harness({ picker }: { picker: boolean }) {
  return (
    <>
      <TripRecordsPage tripId={TRIP_ID} today={DAY} />
      {picker ? <RecordAddVisitPage tripId={TRIP_ID} day={DAY} /> : null}
    </>
  );
}

async function renderHarness() {
  const utils = render(<Harness picker />, {
    wrapper: wrapperFor(makeClient()),
  });
  await screen.findByTestId(pickId('p2'));
  await waitFor(() => expect(dayVisitHits().length).toBeGreaterThan(0));
  return utils;
}

const visitCards = () => screen.queryAllByTestId(/^record-trip-visit-card-/);

/** 붙잡힌 POST — release 전까지 응답하지 않는다. */
function holdPost(): () => void {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  respondPost = async (body) => {
    await gate;
    return succeed(body);
  };
  return () => release();
}

async function flush(ms = 30): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

describe('🔴 AC-5 · 후보는 GET /places 결과만, 여행 목적지로 좁힌다', () => {
  it('P5-a: 여행 조회가 끝나기 전엔 장소를 묻지 않고, 끝나면 region=부산 으로만 묻는다', async () => {
    // 준비 — 여행 응답을 붙잡는다.
    let releaseTrip: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseTrip = resolve;
    });
    server.use(
      http.get(`${BASE}/trips/:tripId`, async () => {
        await gate;
        return HttpResponse.json(
          tripJson([{ seq: 1, region: '부산', nights: 2 }])
        );
      })
    );

    // 실행 — 렌더하고 여행 요청이 나간 뒤 조금 더 흘린다.
    render(<RecordAddVisitPage tripId={TRIP_ID} day={DAY} />, {
      wrapper: wrapperFor(makeClient()),
    });
    await waitFor(() =>
      expect(
        hitsOf('GET', `/api/v1/trips/${TRIP_ID}`).length
      ).toBeGreaterThanOrEqual(1)
    );
    await flush(50);

    // 단언 ① — 여행을 모르는 동안 장소 요청 0건.
    expect(placeHits()).toHaveLength(0);

    // 실행 — 여행 응답을 푼다.
    releaseTrip();
    await screen.findByTestId(rowId('p1'));

    // 단언 ② — 나간 장소 요청은 전부 region=부산.
    // 정확값 — 목적지 1곳이면 후보 조회는 정확히 1건이다(TRIP-1617: 관측해 잠갔다. 중복 호출이 끼면 red).
    expect(regionsOf(placeHits())).toEqual(['부산']);
    expect(randomKeysOf(placeHits())).toHaveLength(0);
  });

  it('P5-b: 목적지가 부산·경주면 지역마다 묻고 두 지역 후보를 함께 보여 준다', async () => {
    server.use(
      http.get(`${BASE}/trips/:tripId`, () =>
        HttpResponse.json(
          tripJson([
            { seq: 1, region: '부산', nights: 1 },
            { seq: 2, region: '경주', nights: 1 },
          ])
        )
      )
    );

    render(<RecordAddVisitPage tripId={TRIP_ID} day={DAY} />, {
      wrapper: wrapperFor(makeClient()),
    });

    expect(await screen.findByTestId(rowId('p1'))).toBeOnTheScreen();
    expect(await screen.findByTestId(rowId('g1'))).toBeOnTheScreen();
    expect([...new Set(regionsOf(placeHits()))].sort()).toEqual([
      '경주',
      '부산',
    ]);
    expect(randomKeysOf(placeHits())).toHaveLength(0);
  });

  it.each([
    [
      '1곳',
      [{ seq: 1, region: '부산', nights: 2, regionCode: '26350' }],
      ['26350'],
    ],
    [
      '2곳',
      [
        { seq: 1, region: '부산', nights: 1, regionCode: '26350' },
        { seq: 2, region: '경주', nights: 1, regionCode: '47130' },
      ],
      ['26350', '47130'],
    ],
  ])(
    'TRIP-1809 · 목적지 %s 이면 이름과 함께 코드를 싣는다',
    async (_name, destinations, codes) => {
      // 준비
      server.use(
        http.get(`${BASE}/trips/:tripId`, () =>
          HttpResponse.json(tripJson(destinations))
        )
      );

      // 실행
      render(<RecordAddVisitPage tripId={TRIP_ID} day={DAY} />, {
        wrapper: wrapperFor(makeClient()),
      });
      await waitFor(() => expect(placeHits().length).toBe(codes.length));

      // 단언
      expect(
        placeHits()
          .map((hit) => new URL(hit.url).searchParams.get('regionCode'))
          .sort()
      ).toEqual(codes);
      expect(regionsOf(placeHits())).not.toContain(null);
    }
  );

  it.each([
    [
      '여행 조회 실패(404)',
      () =>
        HttpResponse.json(
          { error: { code: 'TRIP_NOT_FOUND', message: 'gone' } },
          { status: 404 }
        ),
    ],
    ['목적지 0곳', () => HttpResponse.json(tripJson([]))],
  ])('P5-c: %s 이면 region 없이 묻는다', async (_label, respondTrip) => {
    server.use(http.get(`${BASE}/trips/:tripId`, respondTrip));

    render(<RecordAddVisitPage tripId={TRIP_ID} day={DAY} />, {
      wrapper: wrapperFor(makeClient()),
    });

    // 앵커 — 경주 장소까지 보인다(지역으로 안 좁혔다).
    expect(await screen.findByTestId(rowId('g1'))).toBeOnTheScreen();
    // 정확값 — region 없는 조회가 정확히 1건(TRIP-1617: 관측해 잠갔다).
    expect(regionsOf(placeHits())).toEqual([null]);
    // TRIP-1756 — 404(없음)·목적지 0곳은 지금처럼 안내 없이 연다(여행 조회는 gating 이라 이미 끝난 뒤다).
    expect(screen.queryByTestId('record-add-visit-region-notice')).toBeNull();
  });

  it('P5-d: 행은 서버가 준 후보 그대로이고, 각 행에 장소 이름이 있다', async () => {
    await renderPicker();

    const ids = screen
      // `-photo-{id}` 사진 칸 testID 도 같은 접두라 행 루트만 남긴다(사이클 20261022-place-category-covers —
      // 사진 칸이 사진 유무와 상관없이 항상 생겨 접두 정규식이 행 수를 두 배로 센다).
      .getAllByTestId(/^record-add-visit-row-(?!photo-)/)
      .map((node) => node.props.testID as string)
      .sort();
    expect(ids).toEqual([rowId('p1'), rowId('p2'), rowId('p3')]);
    expect(
      within(screen.getByTestId(rowId('p1'))).getByText('감천문화마을')
    ).toBeTruthy();
  });
});

describe('후보 행 사진 칸 — 사진 없는 장소는 카테고리 생성 이미지 (사이클 20261022-place-category-covers)', () => {
  it('P5-e: 행마다 그 장소의 category·poiId 로 고른 그림이 같은 칸(record-add-visit-row-photo-{poiId})에 선다', async () => {
    await renderPicker();

    // p1(명소·변형 2) · p2(야경·변형 3) — 이 페이지가 category 를 행 카드에 안 넘기면 둘 다 폴백이다.
    expect(
      screen.getByTestId('record-add-visit-row-photo-p1').props.source
    ).toEqual([coverFor('명소', 'p1')]);
    expect(
      screen.getByTestId('record-add-visit-row-photo-p2').props.source
    ).toEqual([coverFor('야경', 'p2')]);
  });

  // TRIP-1740 AC-7(T5) — 후보 응답 `Place` 의 imageLicense(TYPE1)가 `RecordAddVisitPage` 행 조립을 지나 사진 칸까지 간다.
  it('P5-f: TYPE1 서버 사진 후보(p3)는 사진 칸까지 유형이 닿아 cover 이고 출처 글자가 붙는다', async () => {
    await renderPicker();

    expectTypeOnePhotoDelivered(
      'record-add-visit-row-photo-p3',
      'https://example.com/jeonpo.jpg'
    );
  });
});

describe('🔴 AC-6 · 검색은 서버 q 로, 0건이면 안내', () => {
  it('P6-a: 검색어를 넣으면 q 를 실어 다시 묻고 서버가 거른 후보만 남는다', async () => {
    await renderPicker();

    fireEvent.changeText(screen.getByTestId('record-add-visit-search'), '해');

    await waitFor(() =>
      expect(
        placeHits().some(
          (hit) => new URL(hit.url).searchParams.get('q') === '해'
        )
      ).toBe(true)
    );
    // 디바운스 뒤 키가 바뀌면 옛 목록이 내려간 로딩 창이 잠깐 있다 — p1 이 사라진 직후가 아니라 p2 도착까지 기다린다(TRIP-1617).
    await waitFor(() => {
      expect(screen.queryByTestId(rowId('p1'))).not.toBeOnTheScreen();
      expect(screen.getByTestId(rowId('p2'))).toBeOnTheScreen();
    });
  });

  it('P6-b: 결과가 있으면 안내가 없고, 0건이 되면 "검색 결과가 없어요" 가 뜬다', async () => {
    await renderPicker();
    expect(screen.queryByTestId('record-add-visit-empty')).toBeNull();

    fireEvent.changeText(
      screen.getByTestId('record-add-visit-search'),
      '없는장소'
    );

    expect(
      await screen.findByTestId('record-add-visit-empty')
    ).toHaveTextContent(EMPTY_COPY);
  });
});

describe('🔴 TRIP-1617 · 검색은 300ms 멈춰야 묻고, 옛 검색어 요청은 실제로 끊긴다', () => {
  // 개념: **디바운스**는 "입력이 멈춘 뒤 N ms 가 지나야 반영"하는 기법이다. 서버 키(q)만 늦추고 입력칸 글자는 즉시 보인다.
  // 지역 수 환산 — 이 화면은 d04 의 "지역 미지정=서비스 3지역"이 아니라 여행 목적지 수가 곧 한 파도의 요청 수다(1곳=1건, 2곳=2건).
  const STEPS = ['감', '감천', '감천문화', '감천문화마', '감천문화마을'];
  const FINAL = '감천문화마을';
  const qOf = (hit: { url: string }) => new URL(hit.url).searchParams.get('q');
  const search = () => screen.getByTestId('record-add-visit-search');
  /** 후보 행 testID 들(`-photo-{id}` 사진 칸은 같은 접두라 뺀다). */
  const rowIds = () =>
    screen
      .queryAllByTestId(/^record-add-visit-row-(?!photo-)/)
      .map((node) => node.props.testID as string);

  /** 키 입력 간격(실제 타이핑은 100ms 안팎)으로 글자를 하나씩 늘려 입력한다 — 디바운스 없는 구현은 글자마다 요청이 나간다. */
  async function typeSteps(steps: string[]): Promise<void> {
    for (const text of steps) {
      fireEvent.changeText(search(), text);
      await flush(60);
    }
  }

  function serveTwoRegionTrip(): void {
    server.use(
      http.get(`${BASE}/trips/:tripId`, () =>
        HttpResponse.json(
          tripJson([
            { seq: 1, region: '부산', nights: 1 },
            { seq: 2, region: '경주', nights: 1 },
          ])
        )
      )
    );
  }

  // 느린 서버 케이스의 문 — 실패해도 끝에 연다(붙잡힌 응답이 남으면 jest 가 안 끝난다).
  let releaseSlow: () => void = () => {};
  afterEach(() => releaseSlow());

  it('AC4-a · 목적지 2곳에서 5글자를 연달아 쳐도 새 요청은 최종 검색어로 지역당 1건, 모두 2건뿐이다', async () => {
    serveTwoRegionTrip();
    render(<RecordAddVisitPage tripId={TRIP_ID} day={DAY} />, {
      wrapper: wrapperFor(makeClient()),
    });
    await screen.findByTestId(rowId('g1'));
    const before = placeHits().length;
    // 앵커 — 첫 조회 한 파도 = 목적지 수.
    expect(before).toBe(2);

    await typeSteps(STEPS);

    await waitFor(() => expect(rowIds()).toEqual([rowId('p1')]));
    // 최종 파도 도착 뒤에도 300ms+ 더 흘려 늦게 나오는 요청까지 센다 — 안 흘리면 "더는 없다"가 공허하다.
    await flush(400);
    const fresh = placeHits().slice(before);
    expect(regionsOf(fresh).sort()).toEqual(['경주', '부산']);
    // 중간 글자('감'·'감천'…) 요청은 한 건도 없다 — 새 요청 전부가 최종 검색어다.
    fresh.forEach((hit) => expect(qOf(hit)).toBe(FINAL));
  });

  it('AC4-b · 목적지 1곳(단일 지역 경로)에서도 5글자를 연달아 쳐도 새 요청은 최종 검색어 1건뿐이다', async () => {
    await renderPicker();
    const before = placeHits().length;
    expect(before).toBe(1);

    await typeSteps(STEPS);

    await waitFor(() => expect(rowIds()).toEqual([rowId('p1')]));
    await flush(400);
    const fresh = placeHits().slice(before);
    expect(regionsOf(fresh)).toEqual(['부산']);
    expect(qOf(fresh[0])).toBe(FINAL);
  });

  it('AC4-c · 목적지 2곳 느린 서버에서 검색어를 바꾸면 옛 요청 2건이 끊기고, "검색 결과가 없어요" 는 중간에 뜨지 않으며 최종 결과 행이 그려진다', async () => {
    serveTwoRegionTrip();
    render(<RecordAddVisitPage tripId={TRIP_ID} day={DAY} />, {
      wrapper: wrapperFor(makeClient()),
    });
    await screen.findByTestId(rowId('g1'));
    // 신호 관측은 서버 쪽에서 한다 — 앱이 보낸 요청의 AbortSignal 이 끊겼는지를 msw 가 `request.signal` 로 안다
    // (훅 내부 스파이가 아니라 네트워크 경계 기준이라 "신호를 읽지 않아 안 끊기는" 회귀가 그대로 보인다).
    const seen: { q: string | null; signal: AbortSignal }[] = [];
    const gate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    server.use(
      http.get(`${BASE}/places`, async ({ request }) => {
        const params = new URL(request.url).searchParams;
        const q = params.get('q');
        const region = params.get('region');
        seen.push({ q, signal: request.signal });
        if (q === '감') await gate; // '감' 만 느리다 — '감천' 은 즉시 답한다
        const items = PLACES.filter(
          (p) =>
            (region === null || p.region === region) &&
            (!q || p.nameKo.includes(q))
        );
        return HttpResponse.json({ items, nextCursor: null });
      })
    );
    const seenOf = (q: string) => seen.filter((entry) => entry.q === q);

    fireEvent.changeText(search(), '감');
    // 디바운스가 지난 뒤 '감' 이 지역마다 출발했고 서버가 붙잡고 있다(앵커 — 없으면 아래 aborted 가 공허하다).
    await waitFor(() => expect(seenOf('감')).toHaveLength(2));
    seenOf('감').forEach((entry) => expect(entry.signal.aborted).toBe(false));
    // 조회 중에는 빈 안내를 안 띄운다(깜빡임) — 후보가 비어 있어도 성공 전이라 아니다.
    expect(screen.queryByTestId('record-add-visit-empty')).toBeNull();

    fireEvent.changeText(search(), '감천');
    await waitFor(() => expect(rowIds()).toEqual([rowId('p1')]));

    // 옛 요청 2건 모두 끊김 · 새 요청은 안 끊김 · 호출 수 정확값(재시도·중복 없음).
    expect(seenOf('감')).toHaveLength(2);
    seenOf('감').forEach((entry) => expect(entry.signal.aborted).toBe(true));
    expect(seenOf('감천')).toHaveLength(2);
    seenOf('감천').forEach((entry) => expect(entry.signal.aborted).toBe(false));
    expect(screen.queryByTestId('record-add-visit-empty')).toBeNull();

    // 붙잡힌 옛 응답이 뒤늦게 풀려도 화면은 그대로다 — 끊긴 요청의 뒤늦은 결과가 새 결과를 덮지 않는다.
    releaseSlow();
    await flush(100);
    expect(rowIds()).toEqual([rowId('p1')]);
    expect(screen.queryByTestId('record-add-visit-empty')).toBeNull();
    expect(seenOf('감')).toHaveLength(2);
  });
});

describe('🔴 AC-7·AC-8 · 고르면 slotKey 없는 도착이 정확히 1회, 성공하면 뒤로', () => {
  it('P7: 계획에 없는 곳을 고르면 {slotKey:null, poiId, MANUAL} 로 1회 POST 하고 뒤로 1회 간다', async () => {
    await renderPicker();

    // 화면 카피(01b E2) — 시트 제목과 행 버튼.
    expect(screen.getByText('방문 추가')).toBeTruthy();
    expect(screen.getByTestId(pickId('p2'))).toHaveTextContent('기록');

    // 실행
    fireEvent.press(screen.getByTestId(pickId('p2')));

    // 단언
    await waitFor(() => expect(router.back).toHaveBeenCalledTimes(1));
    expect(postBodies).toEqual([
      { slotKey: null, poiId: 'p2', source: 'MANUAL' },
    ]);
    expect(postHits()).toHaveLength(1);
  });

  it('P8: 그날 계획에 있는 곳(p1)을 골라도 slotKey 를 추측해 싣지 않는다', async () => {
    await renderPicker();

    fireEvent.press(screen.getByTestId(pickId('p1')));

    await waitFor(() => expect(postBodies).toHaveLength(1));
    expect(postBodies).toEqual([
      { slotKey: null, poiId: 'p1', source: 'MANUAL' },
    ]);
  });
});

describe('🔴 AC-9 · 진행 중엔 어떤 행을 눌러도 두 번째 POST 가 없다', () => {
  it('P9: 첫 POST 응답 전 같은 곳·다른 곳을 눌러도 POST 는 1건, 오류 안내도 없다', async () => {
    const release = holdPost();
    await renderPicker();

    // 실행 ① — 첫 선택, 요청이 실제로 출발할 때까지 기다린다.
    fireEvent.press(screen.getByTestId(pickId('p2')));
    await waitFor(() => expect(postHits()).toHaveLength(1));

    // 실행 ② — 진행 중에 같은 곳·다른 곳을 누른다.
    fireEvent.press(screen.getByTestId(pickId('p2')));
    fireEvent.press(screen.getByTestId(pickId('p3')));
    await flush();

    // 단언 — 두 번째 요청 없음, 행은 그대로(화면에 머묾), 연타는 오류가 아니다.
    expect(postHits()).toHaveLength(1);
    expect(screen.getByTestId(pickId('p3'))).toBeOnTheScreen();
    expect(screen.queryByTestId('record-add-visit-error')).toBeNull();

    // 응답이 오면 뒤로 1회, 여전히 POST 1건.
    release();
    await waitFor(() => expect(router.back).toHaveBeenCalledTimes(1));
    expect(postHits()).toHaveLength(1);
    expect(postBodies.map((body) => body.poiId)).toEqual(['p2']);
    expect(screen.queryByTestId('record-add-visit-error')).toBeNull();
  });
});

describe('🔴 AC-10 · 실패하면 알리고 머문다, 다시 누르면 재시도된다', () => {
  it.each([
    [
      '404',
      () =>
        HttpResponse.json(
          { error: { code: 'TRIP_NOT_FOUND', message: 'gone' } },
          { status: 404 }
        ),
    ],
    ['네트워크', () => HttpResponse.error()],
  ])(
    'P10: POST %s 실패 → 오류 안내·뒤로 0회·j01 낙관 카드 없음 → 재시도 성공하면 뒤로 가고 안내가 사라진다',
    async (_label, fail) => {
      respondPost = () => fail();
      await renderHarness();
      expect(visitCards()).toHaveLength(0);

      // 실행 ① — 실패하는 선택.
      fireEvent.press(screen.getByTestId(pickId('p2')));

      // 단언 ① — 문구 그대로 안내, 피커에 머묾, j01 에 낙관 카드가 남지 않음.
      expect(
        await screen.findByTestId('record-add-visit-error')
      ).toHaveTextContent(ERROR_COPY);
      expect(router.back).not.toHaveBeenCalled();
      expect(screen.queryByTestId(cardId('optimistic:p2'))).toBeNull();
      expect(visitCards()).toHaveLength(0);

      // 실행 ② — 서버가 회복된 뒤 다시 누른다.
      respondPost = succeed;
      fireEvent.press(screen.getByTestId(pickId('p2')));

      // 단언 ② — 재시도 요청이 나가고, 성공해 뒤로 가며, 안내는 사라진다.
      await waitFor(() => expect(router.back).toHaveBeenCalledTimes(1));
      expect(postHits()).toHaveLength(2);
      expect(screen.queryByTestId('record-add-visit-error')).toBeNull();
      expect(visitCards()).toHaveLength(1);
    }
  );
});

describe('🔴 AC-11·AC-12 · j01 카드가 재조회 없이 늘고, 제목은 고른 장소 이름이다', () => {
  it('P11: 응답 전 낙관 카드부터 이름으로 서고, 응답 뒤 실 카드도 이름이다(poiId 노출 없음)', async () => {
    const release = holdPost();
    await renderHarness();

    // 실행 — 고른다(응답은 붙잡혀 있다).
    fireEvent.press(screen.getByTestId(pickId('p2')));

    // 단언 ① — 낙관 카드 제목이 이름.
    const optimistic = await screen.findByTestId(cardId('optimistic:p2'));
    expect(within(optimistic).getByText('해운대 해수욕장')).toBeTruthy();

    // 단언 ② — 응답으로 바뀐 실 카드도 이름, poiId 는 어디에도 글자로 없다.
    release();
    const real = await screen.findByTestId(cardId('v-new-1'));
    expect(within(real).getByText('해운대 해수욕장')).toBeTruthy();
    expect(screen.queryByText('p2')).toBeNull();
  });

  it('P12: 같은 곳을 두 번 추가하면 카드가 1→2→3 장이 되고, 그날 방문 목록은 다시 묻지 않는다', async () => {
    visitsOfDay = [completedVisit()];
    const { rerender } = await renderHarness();
    await screen.findByTestId(cardId('v-a'));
    expect(visitCards()).toHaveLength(1);
    const listFetches = dayVisitHits().length;

    // 실행 ① — 첫 추가.
    fireEvent.press(screen.getByTestId(pickId('p2')));
    await screen.findByTestId(cardId('v-new-1'));
    expect(visitCards()).toHaveLength(2);

    // 실행 ② — 피커를 닫았다 다시 열어(j01 → [방문 추가]) 같은 곳을 또 고른다.
    rerender(<Harness picker={false} />);
    rerender(<Harness picker />);
    fireEvent.press(await screen.findByTestId(pickId('p2')));
    await screen.findByTestId(cardId('v-new-2'));

    // 단언 — 3장, 두 즉석 카드 모두 이름, 방문 목록 재조회 없음.
    expect(visitCards()).toHaveLength(3);
    expect(
      within(screen.getByTestId(cardId('v-new-1'))).getByText('해운대 해수욕장')
    ).toBeTruthy();
    expect(
      within(screen.getByTestId(cardId('v-new-2'))).getByText('해운대 해수욕장')
    ).toBeTruthy();
    expect(dayVisitHits()).toHaveLength(listFetches);
  });
});

/* ──── TRIP-1416 · 방문 추가 피커 지도는 그날 일정 핀으로 연다 (Q-115 후반) ────
 * 지금 피커는 장소 조회 첫 항목(이름순) 좌표를 중심으로, 핀 없이 연다 — 해운대 날에 부산 연산동이 뜬다.
 * 고친 뒤: 라우트 `day` 의 일정 슬롯 중 좌표 있는 곳으로 번호 핀을 세우고(h13 `buildDraftPins` 선례, Seed Q5)
 * 셸의 핀 맞춤(`fitPins`)을 켠다. 일정 조회는 j01 과 같은 캐시 키다.
 *
 * 무엇을 보장하나:
 *  - 🔴 PM1 (AC-6) 그날 좌표 있는 슬롯 2곳만 핀이 되고(좌표 없는 슬롯·다른 날 슬롯은 빠짐) fitPins 가 켜진다.
 *  - 🟢 PM2 (AC-7) 그날 슬롯에 좌표가 없으면 핀 0 · 지금처럼 첫 후보 중심.
 *  - 🟢 PM3 (AC-7) 일정에 그날이 없으면 핀 0 · 첫 후보 중심(첫 날로 폴백하지 않는다 — PlaceAddPage 와 다르다).
 *  - 🟢 PM4 (AC-7·INV-4) 일정 조회가 실패해도 후보 목록·고르기가 그대로 된다 · 첫 후보 중심.
 *  - 🟢 PM5 (AC-7) 후보도 없고 그날 좌표도 없으면 서울 기본 중심.
 * ⚠️ 이 파일은 지도를 관찰 목(`map-root`)으로 바꾼다 → region 을 못 본다. 여기선 **페이지가 넘기는 핀·fitPins**
 *   까지만 보고, 띠 맞춤 자체는 같은 셸을 실물 지도로 태우는 `MapSheetShell.test.tsx` FB1 이 지킨다(02a §3-5).
 *   실제 화면에 핀이 보이는지는 6-b(AC-11).
 *
 * 3동작 뼈대: 준비=일정 응답/캐시 선적재 → 실행=피커 렌더(·고르기) → 단언=map-root 의 pins·fitPins·중심 텍스트.
 */

const NEXT_DAY = '2026-08-21';
const FIRST_CANDIDATE_TEXT = '35.1587,129.1604';
const SEOUL_TEXT = '37.5665,126.978';

function slotAt(poiId: string, lat: number | null, lng: number | null) {
  return {
    poiId,
    nameKo: poiId,
    startAt: '10:00:00',
    endAt: '11:00:00',
    isFixed: false,
    endsNextDay: false,
    hasViolation: false,
    tags: [] as string[],
    alternatives: [] as never[],
    lat,
    lng,
  };
}

function itineraryOf(
  days: { date: string; slots: ReturnType<typeof slotAt>[] }[]
) {
  return { ...itinerary(), days };
}

/** 그날 = 해운대(좌표) · 좌표 없음 · 광안리(좌표), 다음 날 = 감천(좌표). */
const DAY_WITH_COORDS = itineraryOf([
  {
    date: DAY,
    slots: [
      slotAt('haeundae', 35.1631, 129.1635),
      slotAt('nocoord', null, null),
      slotAt('gwangalli', 35.1532, 129.1186),
    ],
  },
  { date: NEXT_DAY, slots: [slotAt('gamcheon', 35.0975, 129.0106)] },
]);

function mapPins(): { lat: number; lng: number }[] {
  return (
    (screen.getByTestId('map-root').props.pins as
      { lat: number; lng: number }[] | undefined) ?? []
  );
}

/** 일정을 캐시에 먼저 넣고 피커를 그린다 — j01 에서 들어오는 실제 경로와 같고, "핀 0" 단언의 시점을 고정한다(02a ★9). */
async function renderPickerWithCachedItinerary(
  data: ReturnType<typeof itineraryOf>
): Promise<void> {
  server.use(
    http.get(`${BASE}/trips/:tripId/itinerary`, () => HttpResponse.json(data))
  );
  const client = newTestQueryClient();
  client.setQueryData(getGetTripsTripIdItineraryQueryKey(TRIP_ID), data);
  render(<RecordAddVisitPage tripId={TRIP_ID} day={DAY} />, {
    wrapper: wrapperFor(client),
  });
  await screen.findByTestId(rowId('p1'));
}

describe('방문 추가 피커 · 그날 일정 핀 (AC-6·AC-7 · Q-115)', () => {
  // TRIP-1416
  it('PM1 그날 좌표 있는 슬롯 2곳(해운대·광안리)만 핀이 되고 fitPins 가 켜진다 — 좌표 없는 슬롯·다음 날 슬롯은 빠진다', async () => {
    // 준비
    server.use(
      http.get(`${BASE}/trips/:tripId/itinerary`, () =>
        HttpResponse.json(DAY_WITH_COORDS)
      )
    );

    // 실행
    await renderPicker();

    // 단언 — 일정이 늦게 와도 도착하면 그날 핀으로 바뀐다(Seed Q6).
    await waitFor(() =>
      expect(mapPins().map((pin) => [pin.lat, pin.lng])).toEqual([
        [35.1631, 129.1635],
        [35.1532, 129.1186],
      ])
    );
    expect(screen.getByTestId('map-root').props.fitPins).toBe(true);
  });

  it('PM2 그날 슬롯에 좌표가 없으면 핀이 없고 지금처럼 첫 후보 좌표가 중심이다', async () => {
    await renderPickerWithCachedItinerary(
      itineraryOf([
        { date: DAY, slots: [slotAt('nocoord', null, null)] },
        { date: NEXT_DAY, slots: [slotAt('gamcheon', 35.0975, 129.0106)] },
      ])
    );

    expect(mapPins()).toHaveLength(0);
    expect(screen.getByTestId('map-root')).toHaveTextContent(
      FIRST_CANDIDATE_TEXT
    );
  });

  it('PM3 일정에 그날이 없으면 첫 날로 폴백하지 않는다 — 핀 없이 첫 후보 좌표가 중심이다', async () => {
    await renderPickerWithCachedItinerary(
      itineraryOf([
        { date: NEXT_DAY, slots: [slotAt('gamcheon', 35.0975, 129.0106)] },
      ])
    );

    expect(mapPins()).toHaveLength(0);
    expect(screen.getByTestId('map-root')).toHaveTextContent(
      FIRST_CANDIDATE_TEXT
    );
  });

  it('PM4 일정 조회가 실패해도 후보가 뜨고 고를 수 있으며, 지도는 첫 후보 중심이다 (INV-4)', async () => {
    // 준비
    server.use(
      http.get(`${BASE}/trips/:tripId/itinerary`, () =>
        HttpResponse.json({ message: 'boom' }, { status: 500 })
      )
    );
    await renderPicker();
    await flush();

    // 실행
    fireEvent.press(screen.getByTestId(pickId('p2')));

    // 단언
    await waitFor(() => expect(postHits()).toHaveLength(1));
    expect(mapPins()).toHaveLength(0);
    expect(screen.getByTestId('map-root')).toHaveTextContent(
      FIRST_CANDIDATE_TEXT
    );
  });

  it('PM5 후보도 없고 그날 좌표도 없으면 서울 기본 중심이다', async () => {
    // 준비 — 장소 0건.
    server.use(
      http.get(`${BASE}/places`, () =>
        HttpResponse.json({ items: [], nextCursor: null })
      )
    );

    // 실행
    render(<RecordAddVisitPage tripId={TRIP_ID} day={DAY} />, {
      wrapper: wrapperFor(makeClient()),
    });
    await waitFor(() => expect(placeHits().length).toBeGreaterThan(0));
    await flush();

    // 단언
    expect(mapPins()).toHaveLength(0);
    expect(screen.getByTestId('map-root')).toHaveTextContent(SEOUL_TEXT);
  });
});

/**
 * TRIP-1433 · Q-142 — 즉석 방문 피커도 장소 추가와 같은 규칙으로 같은 이름 장소를 지역·주소로 가른다.
 *
 * 1줄 = [지역(있을 때만), #태그…, 카테고리] · 2줄 = 주소(있을 때만, testID `record-add-visit-address-{poiId}`).
 * null·키 없음·빈 문자열·공백뿐은 없음 — 지금 부제 그대로. 이름은 원문 그대로. 고르기 동작은 그대로.
 *
 * ⚠️ 이 파일의 기본 장소 핸들러는 쿼리 `region`(목적지 '부산')과 `Place.region` 이 같은 것만 남긴다. 시군구
 *   '종로구' 같은 표시명은 거기서 지워지므로, 이 묶음은 `/places` 를 쿼리를 보지 않는 고정 응답으로 덮는다.
 * 생김새(줄 수·색·말줄임)는 재지 않는다(README 판정 4 — 6-b 실기 몫).
 *
 * 3동작 뼈대: 준비=고정 응답 → 실행=피커 렌더(·기록) → 단언=행 안의 1줄 문자열·주소 줄 testID·나간 POST.
 */
describe('방문 추가 피커 행 부제 — 같은 이름 장소를 지역·주소로 가른다', () => {
  const ADDRESS_K1 = '서울특별시 종로구 사직로 161';
  const ADDRESS_K5 = '서울특별시 마포구 월드컵북로 400';

  function samePlace(
    poiId: string,
    nameKo: string,
    category: Place['category'],
    tags: string[],
    region: string | null | undefined,
    address: string | null
  ): Place {
    return {
      ...makePlace(poiId, nameKo, category, '부산'),
      tags,
      region,
      address,
    };
  }

  // k5 의 region undefined 는 JSON 으로 나갈 때 키째 빠진다(생성 타입 `region?` 경로).
  const SAME_NAME: Place[] = [
    samePlace('k1', '경복궁', '명소', ['고궁'], '종로구', ADDRESS_K1),
    samePlace('k2', '경복궁', '맛집', ['한식'], '중구', null),
    samePlace('k3', '경복궁', '맛집', ['한식'], null, null),
    samePlace('k4', '경복궁', '맛집', ['한식'], '   ', '  '),
    samePlace('k5', '경복궁', '맛집', ['한식'], undefined, ADDRESS_K5),
    samePlace('k6', '[백년가게]옥미아구찜', '맛집', [], '마산합포구', null),
  ];

  const row = (poiId: string) => screen.getByTestId(rowId(poiId));
  const addressId = (poiId: string) => `record-add-visit-address-${poiId}`;

  beforeEach(() => {
    server.use(
      http.get(`${BASE}/places`, () =>
        HttpResponse.json({ items: SAME_NAME, nextCursor: null })
      )
    );
  });

  // 피커만 그린다 — j01 글자가 섞이면 행 밖 글자까지 모집단이 흐려진다.
  async function renderSameNamePicker(): Promise<void> {
    render(<RecordAddVisitPage tripId={TRIP_ID} day={DAY} />, {
      wrapper: wrapperFor(makeClient()),
    });
    await screen.findByTestId(rowId('k1'));
  }

  it('🔴 R1 · 이름이 같은 두 행은 1줄 맨 앞의 지역이 달라 서로 구분된다', async () => {
    await renderSameNamePicker();

    expect(within(row('k1')).getByText('경복궁')).toBeTruthy();
    expect(within(row('k2')).getByText('경복궁')).toBeTruthy();
    expect(within(row('k1')).getByText('종로구 · #고궁 · 명소')).toBeTruthy();
    expect(within(row('k2')).getByText('중구 · #한식 · 맛집')).toBeTruthy();
  });

  it('🔴 R2 · 주소가 있는 행만 그 행 안에 주소 줄이 원문으로 뜬다', async () => {
    await renderSameNamePicker();

    expect(within(row('k1')).getByTestId(addressId('k1'))).toHaveTextContent(
      ADDRESS_K1
    );
    expect(within(row('k5')).getByText('#한식 · 맛집')).toBeTruthy();
    expect(within(row('k5')).getByTestId(addressId('k5'))).toHaveTextContent(
      ADDRESS_K5
    );
    expect(screen.queryByTestId(addressId('k2'))).toBeNull();
  });

  it('🔴 R3 · 지역·주소가 null·빈 문자열·공백뿐이면 지금 부제 그대로고 주소 줄·"null"·"미확인" 글자가 없다', async () => {
    await renderSameNamePicker();
    // 앵커 — 주소 줄을 그리는 화면에서만 "없다"가 의미 있다.
    expect(within(row('k1')).getByTestId(addressId('k1'))).toBeTruthy();

    for (const poiId of ['k3', 'k4']) {
      expect(within(row(poiId)).getByText('#한식 · 맛집')).toBeTruthy();
      expect(screen.queryByTestId(addressId(poiId))).toBeNull();
      expect(
        within(row(poiId)).queryAllByText(/null|undefined|미확인/)
      ).toEqual([]);
    }
  });

  it('R4 · 이름 접두([백년가게])는 원문 그대로다 (사용자 결정 · 선제 green)', async () => {
    await renderSameNamePicker();

    expect(within(row('k6')).getByText('[백년가게]옥미아구찜')).toBeTruthy();
  });

  it('R5 · 같은 이름 중 둘째 행(k2)을 고르면 k2 로 도착 1회를 기록하고 뒤로 간다 (무회귀 · 선제 green)', async () => {
    await renderSameNamePicker();

    fireEvent.press(screen.getByTestId(pickId('k2')));

    await waitFor(() => expect(router.back).toHaveBeenCalledTimes(1));
    expect(postBodies).toEqual([
      { slotKey: null, poiId: 'k2', source: 'MANUAL' },
    ]);
  });
});

// TRIP-1756 · 조회 실패를 빈 화면·거짓 "전국 목록"으로 접지 않는다(INV-4). 404 는 지금처럼 안내 없음.
// 준비=실패 응답 → 실행=피커 열기(+다시 시도) → 단언=실패 얼굴 testID·글자·나간 요청 수. 로컬 변수 없이 server.use 로만 갈아 끼운다.
describe('🔴 TRIP-1756 · /places 후보 조회가 실패하면 실패 얼굴과 다시 시도가 뜬다', () => {
  const LOAD_ERROR = 'record-add-visit-load-error';
  const LOAD_RETRY = 'record-add-visit-load-retry';
  const FAILURES: [string, () => Response][] = [
    ['500', () => new HttpResponse(null, { status: 500 })],
    ['네트워크', () => HttpResponse.error()],
  ];

  function renderBare() {
    render(<RecordAddVisitPage tripId={TRIP_ID} day={DAY} />, {
      wrapper: wrapperFor(makeClient()),
    });
  }

  it.each(FAILURES)(
    'F1: 여행 1곳에서 /places 가 %s 로 실패하면 0건 안내가 아니라 실패 얼굴이 뜨고 후보 행은 없다',
    async (_label, fail) => {
      server.use(http.get(`${BASE}/places`, () => fail()));

      renderBare();

      const face = await screen.findByTestId(LOAD_ERROR);
      expect(
        within(face).getByText('지금 장소 정보를 불러올 수 없어요')
      ).toBeOnTheScreen();
      expect(screen.getByTestId(LOAD_RETRY)).toHaveTextContent('다시 시도');
      // 0건 안내로 위장하지 않는다 · 후보 행 없음 · 여행 조회 안내와 다른 얼굴이다.
      expect(screen.queryByTestId('record-add-visit-empty')).toBeNull();
      expect(screen.queryByTestId(rowId('p1'))).toBeNull();
      expect(screen.queryByTestId('record-add-visit-region-notice')).toBeNull();
    }
  );

  it('F1r: 서버가 돌아온 뒤 [다시 시도] → 후보가 뜨고 얼굴이 사라지며 /places 는 정확히 +1회, 쿼리 키(문자열)는 그대로다', async () => {
    server.use(
      http.get(`${BASE}/places`, () => new HttpResponse(null, { status: 500 }))
    );
    renderBare();
    await screen.findByTestId(LOAD_ERROR);
    expect(placeHits()).toHaveLength(1);

    server.use(placesHandler());
    fireEvent.press(screen.getByTestId(LOAD_RETRY));

    expect(await screen.findByTestId(rowId('p1'))).toBeOnTheScreen();
    expect(screen.queryByTestId(LOAD_ERROR)).toBeNull();
    expect(placeHits()).toHaveLength(2);
    expect(new URL(placeHits()[1].url).search).toBe(
      new URL(placeHits()[0].url).search
    );
  });

  const TWO_REGIONS_TRIP = () =>
    HttpResponse.json(
      tripJson([
        { seq: 1, region: '부산', nights: 1 },
        { seq: 2, region: '경주', nights: 1 },
      ])
    );

  it('F2: 여행 2곳에서 모든 지역 /places 가 실패하면 같은 실패 얼굴이 뜨고, [다시 시도]는 지역마다 다시 묻는다(+2)', async () => {
    server.use(
      http.get(`${BASE}/trips/:tripId`, TWO_REGIONS_TRIP),
      http.get(`${BASE}/places`, () => new HttpResponse(null, { status: 500 }))
    );
    renderBare();
    await screen.findByTestId(LOAD_ERROR);
    expect(screen.getByTestId(LOAD_RETRY)).toHaveTextContent('다시 시도');
    expect(screen.queryByTestId('record-add-visit-empty')).toBeNull();
    expect([...regionsOf(placeHits())].sort()).toEqual(['경주', '부산']);

    server.use(placesHandler());
    fireEvent.press(screen.getByTestId(LOAD_RETRY));

    expect(await screen.findByTestId(rowId('p1'))).toBeOnTheScreen();
    expect(await screen.findByTestId(rowId('g1'))).toBeOnTheScreen();
    expect(screen.queryByTestId(LOAD_ERROR)).toBeNull();
    expect([...regionsOf(placeHits())].sort()).toEqual([
      '경주',
      '경주',
      '부산',
      '부산',
    ]);
  });

  it('F2p: 한 지역만 실패하면(부분 실패) 실패 얼굴이 아니라 성공한 지역 후보가 뜬다 (무회귀 · 선제 green)', async () => {
    server.use(
      http.get(`${BASE}/trips/:tripId`, TWO_REGIONS_TRIP),
      http.get(`${BASE}/places`, ({ request }) =>
        new URL(request.url).searchParams.get('region') === '경주'
          ? new HttpResponse(null, { status: 500 })
          : HttpResponse.json({
              items: PLACES.filter((p) => p.region === '부산'),
              nextCursor: null,
            })
      )
    );
    renderBare();

    expect(await screen.findByTestId(rowId('p1'))).toBeOnTheScreen();
    expect(screen.queryByTestId(LOAD_ERROR)).toBeNull();
    expect(screen.queryByTestId(rowId('g1'))).toBeNull();
  });

  it('F3: 조회가 성공했는데 0건이면 실패 얼굴이 아니라 0건 안내만 뜬다 (무회귀 · 선제 green)', async () => {
    server.use(
      http.get(`${BASE}/places`, () =>
        HttpResponse.json({ items: [], nextCursor: null })
      )
    );
    renderBare();

    expect(
      await screen.findByTestId('record-add-visit-empty')
    ).toHaveTextContent(EMPTY_COPY);
    expect(screen.queryByTestId(LOAD_ERROR)).toBeNull();
  });
});

describe('🔴 TRIP-1756 · 여행 조회가 404 아닌 이유로 실패하면 "여행지 기준이 아니다"를 알린다 (결정 1 = a)', () => {
  const REGION_NOTICE = 'record-add-visit-region-notice';
  const REGION_RETRY = 'record-add-visit-region-retry';
  const TRIP_FAILURES: [string, () => Response][] = [
    ['500', () => new HttpResponse(null, { status: 500 })],
    ['네트워크', () => HttpResponse.error()],
  ];

  function renderBare() {
    render(<RecordAddVisitPage tripId={TRIP_ID} day={DAY} />, {
      wrapper: wrapperFor(makeClient()),
    });
  }

  it.each(TRIP_FAILURES)(
    'R1: 여행 조회가 %s 로 실패하면 전국 후보는 그대로 보이고 그 위에 안내와 [다시 시도]가 뜬다',
    async (_label, fail) => {
      server.use(http.get(`${BASE}/trips/:tripId`, () => fail()));

      renderBare();

      // 목록을 막지 않는다 — 경주 장소(g1)까지 전국이 보인다.
      expect(await screen.findByTestId(rowId('g1'))).toBeOnTheScreen();
      expect(screen.getByTestId(rowId('p1'))).toBeOnTheScreen();
      expect(await screen.findByTestId(REGION_NOTICE)).toHaveTextContent(/\S/);
      expect(screen.getByTestId(REGION_RETRY)).toHaveTextContent(/다시 시도/);
      // 후보 조회 얼굴이 아니다.
      expect(screen.queryByTestId('record-add-visit-load-error')).toBeNull();
    }
  );

  it('R1r: 여행 조회가 돌아온 뒤 [다시 시도] → 여행 GET +1, 안내가 사라지고 목록이 그 여행지(부산)로 좁혀진다', async () => {
    server.use(
      http.get(
        `${BASE}/trips/:tripId`,
        () => new HttpResponse(null, { status: 500 })
      )
    );
    renderBare();
    await screen.findByTestId(REGION_NOTICE);
    await screen.findByTestId(rowId('g1'));
    const tripBefore = hitsOf('GET', `/api/v1/trips/${TRIP_ID}`).length;

    server.use(
      http.get(`${BASE}/trips/:tripId`, () =>
        HttpResponse.json(tripJson([{ seq: 1, region: '부산', nights: 2 }]))
      )
    );
    fireEvent.press(screen.getByTestId(REGION_RETRY));

    await waitFor(() =>
      expect(screen.queryByTestId(REGION_NOTICE)).not.toBeOnTheScreen()
    );
    await waitFor(() =>
      expect(screen.queryByTestId(rowId('g1'))).not.toBeOnTheScreen()
    );
    // 키(region)가 바뀐 새 조회 응답 전엔 한 틱 목록이 빈다 — 동기 getBy 가 아니라 기다려 찾는다.
    expect(await screen.findByTestId(rowId('p1'))).toBeOnTheScreen();
    expect(hitsOf('GET', `/api/v1/trips/${TRIP_ID}`)).toHaveLength(
      tripBefore + 1
    );
    expect(regionsOf(placeHits()).at(-1)).toBe('부산');
  });

  // 5-c 심판 보강(W1) — 안내 줄의 두 조건(로딩이 아님 · 이미 받은 데이터가 없음)을 각각 문다.
  it('RW1: 여행 응답이 아직 안 왔으면(로딩) 안내 줄이 서지 않는다 — 로딩은 실패가 아니다 (선제 green)', async () => {
    server.use(
      http.get(`${BASE}/trips/:tripId`, async () => {
        await delay('infinite');
        return HttpResponse.json(
          tripJson([{ seq: 1, region: '부산', nights: 2 }])
        );
      })
    );
    renderBare();
    await waitFor(() =>
      expect(
        hitsOf('GET', `/api/v1/trips/${TRIP_ID}`).length
      ).toBeGreaterThanOrEqual(1)
    );
    await flush(50);

    expect(screen.queryByTestId(REGION_NOTICE)).toBeNull();
  });

  it('RW2: 여행을 이미 받아 목록이 부산으로 좁혀진 뒤 여행 재조회만 실패하면 안내 줄이 서지 않는다 — 데이터가 있으면 실패가 아니다 (선제 green)', async () => {
    const client = makeClient();
    render(<RecordAddVisitPage tripId={TRIP_ID} day={DAY} />, {
      wrapper: wrapperFor(client),
    });
    expect(await screen.findByTestId(rowId('p1'))).toBeOnTheScreen();
    expect(screen.queryByTestId(rowId('g1'))).toBeNull();
    const tripBefore = hitsOf('GET', `/api/v1/trips/${TRIP_ID}`).length;

    server.use(
      http.get(
        `${BASE}/trips/:tripId`,
        () => new HttpResponse(null, { status: 500 })
      )
    );
    await act(async () => {
      await client.invalidateQueries({
        queryKey: getGetTripsTripIdQueryKey(TRIP_ID),
      });
    });
    await flush(50);

    // 재조회가 실제로 나가 실패했다(앵커) — 그래도 화면은 그대로.
    expect(hitsOf('GET', `/api/v1/trips/${TRIP_ID}`)).toHaveLength(
      tripBefore + 1
    );
    expect(screen.queryByTestId(REGION_NOTICE)).toBeNull();
    expect(screen.getByTestId(rowId('p1'))).toBeOnTheScreen();
  });

  it('R3: 여행 조회와 /places 가 둘 다 실패하면 두 얼굴이 함께 뜬다 (서로 가리지 않는다)', async () => {
    server.use(
      http.get(
        `${BASE}/trips/:tripId`,
        () => new HttpResponse(null, { status: 500 })
      ),
      http.get(`${BASE}/places`, () => new HttpResponse(null, { status: 500 }))
    );
    renderBare();

    expect(await screen.findByTestId(REGION_NOTICE)).toBeOnTheScreen();
    expect(
      await screen.findByTestId('record-add-visit-load-error')
    ).toBeOnTheScreen();
  });

  it('R4: 여행 안내가 떠 있어도 고르기 실패 안내(record-add-visit-error)는 별개로 함께 뜬다', async () => {
    server.use(
      http.get(
        `${BASE}/trips/:tripId`,
        () => new HttpResponse(null, { status: 500 })
      )
    );
    respondPost = () =>
      HttpResponse.json(
        { error: { code: 'TRIP_NOT_FOUND', message: 'gone' } },
        { status: 404 }
      );
    renderBare();
    await screen.findByTestId(REGION_NOTICE);

    fireEvent.press(await screen.findByTestId(pickId('p2')));

    expect(
      await screen.findByTestId('record-add-visit-error')
    ).toHaveTextContent(ERROR_COPY);
    expect(screen.getByTestId(REGION_NOTICE)).toBeOnTheScreen();
  });
});
