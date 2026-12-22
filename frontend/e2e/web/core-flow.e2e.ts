/**
 * 웹 핵심 흐름 E2E — 로그인 상태로 여행을 만들고(1/4~4/4) AI 일정(fake)을 받아, 일정 화면의 인기 숙소 [이동]이
 * `src=itinerary` 아웃바운드를 향하는지까지. 그리고 생성 거절 두 갈래(하루 20건 429 · 목적지 10곳 상한) 안내.
 *
 * 준비물(로컬 전용 — 운영·개발 서버에는 붙지 않는다):
 *  - `docker start trippilot-db trippilot-redis`(리포 루트 docker-compose 의 db·redis, 장소·인기 숙소 시드가 든 로컬 DB)
 *  - 백엔드 develop: `CORS_ALLOWED_ORIGINS=http://localhost:8090 ./gradlew :app:bootRun`(backend/, AI 는 기본 fake)
 *  - 브라우저: `pnpm exec playwright install chromium`(한 번)
 *  - 실행: frontend/ 에서 `pnpm e2e:web` — Metro 웹(8090)은 Playwright 가 이 워크트리에서 띄운다. 결과 폴더는 `OUT`(기본 e2e/web/.out).
 *
 * 운영 요청 0 — 막는 그물과 잡는 그물 두 겹(아래 beforeEach·afterEach).
 *  - 막기: localhost 밖 HTTP 는 route 에서 abort(지도 JS·사진 CDN 포함 — 지도는 대체 얼굴로 뜬다), localhost 밖 WebSocket 은 서버에
 *    잇지 않고 닫는다, 서비스 워커는 설정에서 막는다. 백엔드가 밖으로 302 하는 길은 아웃바운드(`/stays/…/outbound`)뿐이라 그 요청은
 *    가로채 주소만 적고 빈 화면으로 끝낸다 — 로컬 백엔드에도 닿지 않는다(따라가지 않음).
 *  - 잡기: route 는 리다이렉트의 다음 홉을 다시 보지 못한다(실측: continue 한 localhost 요청이 밖으로 302 하면 그 홉은 route 를 건너
 *    나갔다). 그래서 컨텍스트에서 '발생'한 localhost 밖 요청 중 위 abort 를 거치지 않은 것이 한 건이라도 있으면 실패한다. 앱이 원래
 *    부르는 사진 CDN 은 abort 로 끝나므로 발생만으로는 실패시키지 않되, TripPilot 도메인은 abort 됐어도 발생 자체를 실패로 본다.
 * 테스트마다 새 계정(localBackend.newAccount)이라 하루 생성·AI 한도가 서로 새지 않는다. 만든 계정은 실행 끝에 지운다.
 */
import {
  expect,
  test,
  type Page,
  type Request,
} from '@playwright/test';

import {
  SHEET_APPLY_WINDOW_MS,
  WINDOW_MS,
} from '../../src/shared/lib/pressGuard';

import {
  assertLocalStack,
  deleteCreatedAccounts,
  fillDailyTrips,
  newAccount,
  tripCount,
} from './localBackend';

const isLocal = (url: string) =>
  ['localhost', '127.0.0.1'].includes(new URL(url).hostname);

let net: {
  seen: Request[];
  aborted: Set<Request>;
  sockets: string[];
  outbound: string[];
};

test.beforeAll(async ({ baseURL }) => {
  await assertLocalStack(new URL(baseURL ?? '').origin);
});

test.afterAll(() => deleteCreatedAccounts());

test.beforeEach(async ({ context }) => {
  net = { seen: [], aborted: new Set(), sockets: [], outbound: [] };
  context.on('request', (request) => {
    if (!isLocal(request.url())) net.seen.push(request);
  });
  await context.route('**/*', (route) => {
    if (isLocal(route.request().url())) return route.continue();
    net.aborted.add(route.request());
    return route.abort();
  });
  // 나중에 단 route 가 먼저 받는다 — 아웃바운드는 위 continue 까지 가지 않는다.
  await context.route('**/stays/**/outbound**', (route) => {
    net.outbound.push(route.request().url());
    // 204 면 새 탭이 이동을 확정하지 않아 load 가 영영 안 온다 — 빈 HTML 로 끝낸다.
    return route.fulfill({ contentType: 'text/html', body: '' });
  });
  await context.routeWebSocket(
    () => true,
    (socket) => {
      if (isLocal(socket.url())) return socket.connectToServer(); // Metro 핫 리로드
      net.sockets.push(socket.url());
      return socket.close();
    }
  );
});

test.afterEach(() => {
  const urls = (requests: Request[]) => requests.map((r) => r.url());
  expect(
    urls(net.seen.filter((r) => !net.aborted.has(r))),
    'route 의 abort 를 거치지 않은 localhost 밖 요청'
  ).toEqual([]);
  expect(
    urls(net.seen).filter((url) =>
      new URL(url).hostname.endsWith('trippilot.co.kr')
    ),
    'TripPilot 도메인 요청'
  ).toEqual([]);
  expect(net.sockets, 'localhost 밖 WebSocket').toEqual([]);
});

// 기간 시트는 오늘 달에서 열린다 — 다음 달 15일이면 언제 돌려도 미래이고 [다음 달] 한 번으로 닿는다(e2e/run.mjs 와 같은 규칙).
function nextMonth15(): string {
  const kst = new Date(Date.now() + 9 * 3600e3);
  return new Date(
    Date.UTC(kst.getUTCFullYear(), kst.getUTCMonth() + 1, 15)
  )
    .toISOString()
    .slice(0, 10);
}

/** 새 계정 토큰을 웹 저장소(localStorage)에 넣은 채로 홈을 연다 — 콜드 스타트가 저장 토큰으로 로그인 상태가 된다. */
async function openHomeLoggedIn(page: Page) {
  const { accountId, accessToken, refreshToken } = await newAccount();
  await page.addInitScript(
    (t) => {
      localStorage.setItem('accessToken', t.accessToken);
      localStorage.setItem('refreshToken', t.refreshToken);
    },
    { accessToken, refreshToken }
  );
  await page.goto('/');
  await expect(page.getByTestId('home-create-trip-fab')).toBeVisible({
    timeout: 120_000, // 첫 진입은 Metro 번들링을 기다린다
  });
  return { accountId, accessToken };
}

/**
 * 화면을 건너가는 누름. 앱은 누름 뒤 `WINDOW_MS` 동안 다음 화면의 누름까지 버린다(pressGuard) — 웹은 전환 이벤트가 없어 창만 남는다.
 * 창 안에 누른 [이 구성으로 일정 짜기]가 무시돼 꼭 갈 곳에 머물렀다(실측).
 */
async function go(page: Page, testId: string) {
  await page.getByTestId(testId).click();
  await page.waitForTimeout(WINDOW_MS);
}

/** 위저드 단계 표시 — 웹 스택은 지난 단계 화면도 마운트해 두므로 보이는 것 하나만 본다. */
const progress = (page: Page) =>
  page.getByTestId('trip-wizard-progress').filter({ visible: true });

/**
 * 시트의 [적용]을 누르고 시트가 닫히길 기다린 뒤, 앱의 연타 방지 창(`SHEET_APPLY_WINDOW_MS`)만큼 더 쉰다. [적용]은 그 창 동안 화면의
 * 모든 누름을 일부러 버린다(닫히는 시트 자리 [다음]에 떨어지는 둘째 탭 방지, QA L1) — 창 안에 누른 [다음]은 요청 0건이었다(실측).
 * 사람 손 속도에선 안 걸리는 창이라 시간을 앱 상수 그대로 기다린다.
 */
async function apply(page: Page, sheet: string) {
  await page.getByTestId(`trip-wizard-${sheet}-apply`).click();
  await expect(page.getByTestId(`trip-wizard-${sheet}-sheet`)).toBeHidden();
  await page.waitForTimeout(SHEET_APPLY_WINDOW_MS);
}

/** 여행지 시트에서 [도시 추가] → 지역 선택 → 시도 카드 → 지역 한 칸. 담기면 1/4 시트로 돌아온다. */
async function addCity(page: Page, sidoCode: string, regionCode: string) {
  await page.getByTestId('trip-wizard-destination-add').click();
  await page.getByTestId(`explore-region-popular-${sidoCode}`).click();
  await page.getByTestId(`explore-region-${regionCode}`).click();
  await expect(page.getByTestId('trip-wizard-destination-sheet')).toBeVisible();
}

/** 1/4 를 부산 1박 · 다음 달 15일 출발로 채운다(인원은 호출부). */
async function fillBusanOneNight(page: Page, start: string) {
  await go(page, 'home-create-trip-fab');
  await expect(progress(page)).toHaveText('1 / 4');
  await page.getByTestId('trip-wizard-summary-destination').click();
  await addCity(page, '26', '26');
  await expect(page.getByTestId('trip-wizard-destination-row-1')).toContainText(
    '1박'
  );
  await apply(page, 'destination');
  await page.getByTestId('trip-wizard-summary-period').click();
  await page.getByTestId('trip-wizard-period-next').click();
  await page.getByTestId(`trip-wizard-period-cell-${start}`).click();
  await apply(page, 'period');
}

test('여행 만들기 1/4~4/4 → AI 일정(fake) → 일정 화면 인기 숙소 [이동]이 src=itinerary 아웃바운드를 향한다', async ({
  page,
  context,
}) => {
  await openHomeLoggedIn(page);
  const start = nextMonth15();

  // 1/4 — 목적지·날짜·인원(친구 2명).
  await fillBusanOneNight(page, start);
  await page.getByTestId('trip-wizard-summary-companion').click();
  await page.getByTestId('trip-wizard-companion-chip-friend').click();
  await expect(
    page.getByTestId('trip-wizard-companion-party-value')
  ).toHaveText('2명');
  await apply(page, 'companion');
  await expect(page.getByTestId('trip-wizard-summary-companion')).toContainText(
    '친구 2명'
  );
  await go(page, 'trip-wizard-step1-next');

  // 2/4 — 거점은 고르지 않는다(이 화면의 인기 숙소 줄은 trip-new 출처라 여기선 누르지 않는다).
  await expect(page.getByTestId('trip-base-step2-root')).toBeVisible();
  await expect(progress(page)).toHaveText('2 / 4');
  // 불러오는 얼굴에서 누르면 자리가 바뀌는 중이라 아래 [숙소 둘러보기]가 받는다(실측: /stays 로 감) — 빈 얼굴이 뜬 뒤 누른다.
  await expect(page.getByTestId('trip-base-empty-night-1')).toBeVisible();
  await go(page, 'trip-base-nostay-start');

  // 3/4 방식 → 꼭 갈 곳 → 생성. 앱의 단계 표시는 3/4 까지다(꼭 갈 곳·생성 화면엔 단계 표시가 없다).
  await expect(progress(page)).toHaveText('3 / 4');
  await go(page, 'itinerary-method-fullai');
  await go(page, 'itinerary-mustvisit-screen-proceed');

  // 추천안 → 완성 일정 보기. fake 일정이라 1일차 카드가 반드시 있다.
  await expect(page.locator('[data-testid^="slot-stopcard-"]').first()).toBeVisible({
    timeout: 120_000,
  });
  await go(page, 'sheet-cta-button-1');
  await expect(page).toHaveURL(/\/trips\/[^/]+\/itinerary$/);

  // 일정 화면 — 첫 목적지(부산) 인기 숙소 줄. 카드는 인기 숙소 시드(R__seed_curated_stay.sql)에 기댄다.
  const curated = page.getByTestId('itinerary-plan-curated');
  await expect(page.getByTestId('itinerary-plan-curated-title')).toContainText(
    '부산'
  );
  const card = curated.locator('[data-testid^="curated-stay-card-"]').first();
  await card.scrollIntoViewIfNeeded();
  await card.click();
  await expect(page.getByTestId('stay-ota-sheet')).toBeVisible();
  const popup = context.waitForEvent('page');
  await page.getByTestId('stay-ota-confirm').click();
  await (await popup).close();

  await expect.poll(() => net.outbound.length).toBe(1);
  const url = new URL(net.outbound[0]);
  expect(url.origin).toBe('http://localhost:8080');
  expect(url.pathname).toMatch(/^\/api\/v1\/stays\/[^/]+\/outbound$/);
  // 제휴 맥락(이 여행의 날짜·인원)이 실린다 — 부산 1박, 친구 2명.
  expect(Object.fromEntries(url.searchParams)).toEqual({
    checkin: start,
    checkout: new Date(Date.parse(start) + 86400e3).toISOString().slice(0, 10),
    adults: '2',
    src: 'itinerary',
  });
});

test('하루 생성 20건을 넘기면 [다시 시도] 없이 서버 사유가 뜨고 1/4 에 머문다', async ({
  page,
}) => {
  const { accountId, accessToken } = await openHomeLoggedIn(page);
  const start = nextMonth15();
  await fillDailyTrips(accessToken, 20, start);

  await fillBusanOneNight(page, start);
  await go(page, 'trip-wizard-step1-next');

  await expect(
    page.getByTestId('trip-wizard-submit-rejected-banner')
  ).toContainText('오늘은 여행을 20개까지 만들 수 있어요');
  await expect(page.getByTestId('trip-wizard-submit-banner-retry')).toHaveCount(
    0
  );
  await expect(page.getByTestId('trip-wizard-step1-root')).toBeVisible();
  // 거절된 21번째는 행을 남기지 않는다.
  expect(tripCount(accountId)).toBe(20);
});

test('목적지 10곳이면 [도시 추가]가 꺼지고 이유가 한 줄 보인다', async ({
  page,
}) => {
  await openHomeLoggedIn(page);
  await go(page, 'home-create-trip-fab');
  await page.getByTestId('trip-wizard-summary-destination').click();

  // 경북 시군구 10곳 — 지역 선택을 열 번 오간다. 코드는 지역 카탈로그 시드(R__seed_region_catalog.sql)에 기댄다.
  const regions = [
    '47130', '47150', '47170', '47190', '47210',
    '47230', '47250', '47280', '47290', '47760',
  ];
  for (const [i, code] of regions.entries()) {
    await expect(
      page.getByTestId('trip-wizard-destination-max-count-note')
    ).toHaveCount(0);
    await addCity(page, '47', code);
    await expect(
      page.getByTestId(`trip-wizard-destination-row-${i + 1}`)
    ).toBeVisible();
  }

  await expect(page.getByTestId('trip-wizard-destination-add')).toHaveAttribute(
    'aria-disabled',
    'true'
  );
  await expect(
    page.getByTestId('trip-wizard-destination-max-count-note')
  ).toHaveText('도시는 최대 10곳까지 담을 수 있어요');
});
