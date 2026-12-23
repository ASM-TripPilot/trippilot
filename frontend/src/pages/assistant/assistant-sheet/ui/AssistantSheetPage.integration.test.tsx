import type { ReactNode } from 'react';
import { http, HttpResponse } from 'msw';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  act,
  fireEvent,
  render,
  screen,
  userEvent,
  waitFor,
  within,
} from '@testing-library/react-native';
import { Platform } from 'react-native';

import { server } from '@/mocks/server';
import { BASE } from '@/test-support/apiBase';
import { day, itinerary, slot } from '@/test-support/itineraryFixtures';
import { createRequestLog, serveItinerary } from '@/test-support/mswItinerary';
import {
  getGetMeLocationConsentQueryKey,
  getGetTripsTripIdItineraryQueryKey,
} from '@/shared/api/index.hooks';
import { clearAccessToken, setAccessToken } from '@/shared/api/tokenManager';
import { resetPressGuard } from '@/shared/lib/pressGuard';
import { API_BASE, settingsHandlers } from '@/test-support/settingsHandlers';

import { assistantPort } from '../api/assistantClient';
import { assistantKeys } from '../model/assistantQueries';
import type {
  AssistantMessage,
  AssistantSurface,
  OpenSessionResponse,
  SendTurnRequest,
} from '../api/assistantContract';
import {
  assistantSample,
  sampleActionLogs,
  sampleSession,
  startQuickReplies,
  userMessage,
} from '../api/assistantSamples';
import { AssistantSheetPage } from './AssistantSheetPage';
import { newTestQueryClient } from '@/test-support/queryRender';
import { routerSpies } from '@/test-support/expoRouterMock';

/**
 * TRIP-1514 · 도우미 시트 — **기본 어댑터(HttpAssistantAdapter) + MSW** 통합 테스트(U8 FD frontend-components R19).
 * `setAssistantPort` 로 가짜를 끼우지 않는다 — 실 axios 요청이 MSW 로 나가고, 응답 모양은 BE 계약
 * (openapi `/assistant/**` · `assistantContract.ts`)과 같은 샘플(`assistantSamples`)을 쓴다.
 *
 * 무엇을 보장하나: 열기(POST sessions, 여행 id만 싣는다) · TEXT 턴(멱등 키·발화·화면 문맥이 본문에 실린다) ·
 * 제안 [적용](POST apply) 이 409 STALE 이면 낡음 얼굴 + [다시 제안]이 새 턴 id 로 같은 발화를 다시 보낸다 ·
 * 429 TURN_IN_PROGRESS 는 말풍선·입력을 두고 Retry-After 뒤 **같은 clientTurnId** 로 재전송 ·
 * 429 RATE_LIMITED 는 말풍선을 거두고 입력을 돌려주며 다음 전송은 **새 id** · 이력(b06)은 ACTION_LOG 행과 다른 대화 목록.
 *
 * 「일정 보기」 목적지(TRIP-1566)도 이 파일이다 — 누른 시점에 일정 GET 이 몇 번·어떤 응답으로 나갔는지가 계약이라 요청 횟수를
 * 셀 수 있는 MSW 가 필요하다(node 버킷의 FakeAssistantAdapter 는 일정 서버가 없다).
 * 턴 본문의 현재 위치(O-U8-5)도 여기다 — 위치 동의가 생성 훅(`GET /me/location-consent`)이라 MSW 가 있어야 한다.
 *
 * 3동작: 준비=MSW 핸들러 → 실행=렌더·입력·press → 단언=나간 요청 본문·횟수와 보이는 것.
 * ⚠️ MSW `onUnhandledRequest:'error'` 는 테스트를 실패시키지 않는다 — "안 나갔다/몇 번 나갔다" 는 요청 로거로 센다.
 * 실기기 키보드·시트 모션은 jest 가 못 본다(6-b).
 */

// 429 케이스는 Retry-After(1초)를 실시간으로 기다린다 — 기본 test 상한 5초를 이 파일만 넓힌다.
jest.setTimeout(20000);

// 생성 클라이언트의 인증 계층이 `@/shared/storage`(expo-secure-store)를 정적으로 문다(선례 동형).
// eslint-disable-next-line @typescript-eslint/no-require-imports
jest.mock('@/shared/storage', () => require('@/test-support/storageMock'));

const { back: mockBack, replace: mockReplace, push: mockPush } = routerSpies;
jest.mock('expo-router', () =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('@/test-support/expoRouterMock').createExpoRouterMock({
    useRouter: ['push', 'replace', 'back', 'canGoBack'],
  })
);

// 턴 id 는 호출마다 달라야 "같은 id 재시도 / 새 id" 를 가를 수 있다.
let mockUuid = 0;
jest.mock('expo-crypto', () => ({
  randomUUID: () => {
    mockUuid += 1;
    return `turn-${mockUuid}`;
  },
}));

// O-U8-5 — 단말 위치는 expo-location 네이티브라 목으로 갈아 끼운다. 파일 경로로 목하면 `@/shared/location` 배럴로
// 읽어도 같은 목이 닿는다. 팩토리는 끌어올려지므로 화살표로 감싸 호출 시점에 읽는다.
// 인자도 그대로 넘긴다 — 마운트 때 읽기(인자 없음)와 웹 위치 묻기(`{ ask: true }`)를 가른다.
const mockReadDevicePosition = jest.fn();
jest.mock('@/shared/location/readDevicePosition', () => ({
  readDevicePosition: (...args: unknown[]) => mockReadDevicePosition(...args),
}));

const TRIP = '11111111-1111-1111-1111-111111111111';
const SESSION = sampleSession(TRIP);
const UTTERANCE = '둘째 날 오후 카페를 더 조용한 곳으로 바꿔줘';

const log = createRequestLog(server);
let client: QueryClient;
let turnBodies: SendTurnRequest[] = [];

function renderPage(
  queryDefaults: Record<string, unknown> = {},
  props: { surface: AssistantSurface; tripId?: string } = {
    surface: 'ITINERARY',
    tripId: TRIP,
  }
) {
  client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, ...queryDefaults },
      mutations: { retry: false },
    },
  });
  function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
  }
  render(<AssistantSheetPage surface={props.surface} tripId={props.tripId} />, {
    wrapper: Wrapper,
  });
}

function opened(messages: AssistantMessage[] = []): OpenSessionResponse {
  return {
    session: SESSION,
    messages,
    quickReplies: startQuickReplies(true),
    nextBefore: null,
  };
}

function proposalMessage(id: string): AssistantMessage {
  return assistantSample('proposal', { id, tripId: TRIP });
}

/** 열기(POST sessions)·목록(GET sessions) 기본 핸들러 — 페이지는 마운트 때 둘 다 부른다. */
function serveOpen(
  open: OpenSessionResponse = opened(),
  sessionList: unknown[] = []
) {
  server.use(
    http.post(`${BASE}/assistant/sessions`, () => HttpResponse.json(open)),
    http.get(`${BASE}/assistant/sessions`, () => HttpResponse.json(sessionList))
  );
}

/** 턴 POST — 요청마다 `responders` 를 차례로 쓰고(마지막은 반복), 본문은 `turnBodies` 에 쌓는다. */
function serveTurns(...responders: (() => Response | Promise<Response>)[]) {
  let call = 0;
  server.use(
    http.post(
      `${BASE}/assistant/sessions/:sessionId/turns`,
      async ({ request }) => {
        turnBodies.push((await request.json()) as SendTurnRequest);
        const responder = responders[Math.min(call, responders.length - 1)];
        call += 1;
        return responder();
      }
    )
  );
}

const turnOk =
  (...messages: AssistantMessage[]) =>
  () =>
    HttpResponse.json({
      messages: [userMessage('u-1', UTTERANCE), ...messages],
      quickReplies: [],
    });

// 구현 폴백(`retryAfterSeconds ?? 1`)과 다른 값 — 헤더를 읽어야만 안내가 "2초"로 뜬다(W1).
const RETRY_AFTER_SECONDS = '2';
const RATE_LIMIT_WAIT = { timeout: 8000 };

const tooMany =
  (code: string, retryAfter = RETRY_AFTER_SECONDS) =>
  () =>
    HttpResponse.json(
      { error: { code, message: '잠시 후 다시' } },
      { status: 429, headers: { 'Retry-After': retryAfter } }
    );

const turnHits = () => log.hitsFor('POST', '/turns');

async function typeAndSend(text: string): Promise<void> {
  fireEvent.changeText(await screen.findByTestId('assistant-input'), text);
  await act(async () => {
    fireEvent.press(screen.getByTestId('assistant-send'));
  });
}

/** 응답을 붙잡아 두는 약속 — `release()` 전엔 끝나지 않는다. */
function holdResponse() {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { gate, release };
}

/** 위치 동의 응답(`GET /me/location-consent`). 미러는 늘 GRANTED — 판정은 법정 동의(legalConsent)만 본다. */
function serveConsent(legalConsent: boolean) {
  server.use(
    ...settingsHandlers({
      locationConsent: () => ({ osPermissionMirror: 'GRANTED', legalConsent }),
    })
  );
}

beforeAll(() => {
  log.attach();
  server.listen({ onUnhandledRequest: 'error' });
});

beforeEach(() => {
  log.reset();
  turnBodies = [];
  mockUuid = 0;
  mockBack.mockClear();
  mockReplace.mockClear();
  mockPush.mockClear();
  // TRIP-1565 — push 갈래가 여는 모듈 전역 연타 창이 테스트 사이에 새지 않게(파일 최상위)
  resetPressGuard();
  setAccessToken('valid-access');
  // O-U8-5 — 턴 흐름이 위치 동의를 조회한다. 기본은 꺼짐(위치를 안 읽는다) — 위치 describe 가 케이스마다 덮는다.
  // resetHandlers 가 매번 지우므로 beforeAll 이 아니라 여기서 다시 건다. 목 기록도 테스트 사이에 안 지워져 여기서 비운다.
  serveConsent(false);
  mockReadDevicePosition.mockReset().mockResolvedValue(null);
});

afterEach(() => {
  server.resetHandlers();
  clearAccessToken();
  client.clear();
});

afterAll(() => server.close());

describe('도우미 시트 · 열기와 턴 (TRIP-1514 AC-2)', () => {
  it('I1 열기는 POST sessions 1회(여행 id 만 싣는다)·칩과 시작 quick reply 가 뜬다', async () => {
    let openBody: unknown;
    server.use(
      http.post(`${BASE}/assistant/sessions`, async ({ request }) => {
        openBody = await request.json();
        return HttpResponse.json(opened());
      }),
      http.get(`${BASE}/assistant/sessions`, () => HttpResponse.json([]))
    );

    renderPage();

    // TRIP-1526 — 서버가 준 contextChip 문구는 칩 접근성 라벨로 도달하고, 보이는 문구는 surface 라벨이다.
    const chip = await screen.findByTestId('assistant-context-chip');
    expect(chip).toHaveTextContent('이 일정에 관해 질문하기');
    expect(chip.props.accessibilityLabel).toContain(
      '부산 2박 3일 · 등록 숙소 서면'
    );
    // TRIP-1567 — 시작 quick reply 는 칩 안에 접혀 있다가 칩을 누르면 보인다(옛: 열자마자 줄로 보임).
    expect(chip).toBeCollapsed();
    expect(screen.queryByTestId('assistant-quick-reply-qr-review')).toBeNull();
    fireEvent.press(chip);
    expect(
      screen.getByTestId('assistant-quick-reply-qr-review')
    ).toBeOnTheScreen();
    expect(openBody).toEqual({ tripId: TRIP });
    expect(log.hitsFor('POST', '/assistant/sessions')).toBe(1);
  });

  it('I2 TEXT 턴은 멱등 키·발화·화면 문맥을 싣고, 제안 카드가 그려진다', async () => {
    serveOpen();
    serveTurns(turnOk(proposalMessage('m-1')));
    renderPage();
    await screen.findByTestId('assistant-input');
    // 아직 제안 카드가 없다 — 앵커
    expect(screen.queryByTestId('assistant-proposal-apply')).toBeNull();

    await typeAndSend(UTTERANCE);

    expect(
      await screen.findByTestId('assistant-proposal-apply')
    ).toBeOnTheScreen();
    expect(turnHits()).toBe(1);
    expect(turnBodies).toEqual([
      {
        clientTurnId: 'turn-1',
        input: { type: 'TEXT', text: UTTERANCE },
        screen: { surface: 'ITINERARY' },
      },
    ]);
  });
});

describe('도우미 시트 · 제안 적용 (TRIP-1514 AC-2)', () => {
  async function renderWithProposal() {
    serveOpen();
    serveTurns(turnOk(proposalMessage('m-1')), turnOk(proposalMessage('m-2')));
    renderPage();
    await typeAndSend(UTTERANCE);
    await screen.findByTestId('assistant-proposal-apply');
  }

  it('A1 [적용] 이 200 APPLIED 면 POST apply 1회 · 적용했어요 얼굴', async () => {
    await renderWithProposal();
    server.use(
      http.post(`${BASE}/assistant/proposals/:proposalId/apply`, () =>
        HttpResponse.json({
          proposal: { id: 'proposal-m-1', status: 'APPLIED' },
          messages: sampleActionLogs(TRIP).slice(1),
        })
      )
    );

    await act(async () => {
      fireEvent.press(screen.getByTestId('assistant-proposal-apply'));
    });

    expect(await screen.findByText('적용했어요')).toBeOnTheScreen();
    expect(log.hitsFor('POST', '/proposals/proposal-m-1/apply')).toBe(1);
    expect(screen.queryByTestId('assistant-proposal-apply')).toBeNull();
  });

  it('A2 [적용] 이 409 STALE 이면 낡음 얼굴, [다시 제안] 은 새 턴 id 로 같은 발화를 다시 보낸다', async () => {
    await renderWithProposal();
    server.use(
      http.post(`${BASE}/assistant/proposals/:proposalId/apply`, () =>
        HttpResponse.json(
          { error: { code: 'STALE', message: '일정이 바뀌었어요' } },
          { status: 409 }
        )
      )
    );

    await act(async () => {
      fireEvent.press(screen.getByTestId('assistant-proposal-apply'));
    });

    expect(
      await screen.findByTestId('assistant-proposal-stale')
    ).toBeOnTheScreen();
    expect(screen.queryByTestId('assistant-proposal-apply')).toBeNull();
    expect(screen.queryByTestId('assistant-proposal-error')).toBeNull();

    await act(async () => {
      fireEvent.press(screen.getByTestId('assistant-proposal-repropose'));
    });

    // 새 제안(m-2)이 PROPOSED 로 도착해 [적용] 이 다시 하나 생긴다
    expect(
      await screen.findByTestId('assistant-proposal-apply')
    ).toBeOnTheScreen();
    expect(turnHits()).toBe(2);
    expect(turnBodies[1].input).toEqual({ type: 'TEXT', text: UTTERANCE });
    expect(turnBodies[1].clientTurnId).not.toBe(turnBodies[0].clientTurnId);
  });
});

describe('도우미 시트 · 429 (TRIP-1514 AC-2 · TRIP-1409)', () => {
  it('T1 TURN_IN_PROGRESS — 말풍선·입력을 두고 Retry-After 뒤 [다시 보내기] 는 같은 clientTurnId', async () => {
    serveOpen();
    serveTurns(tooMany('TURN_IN_PROGRESS'), turnOk(proposalMessage('m-1')));
    renderPage();

    await typeAndSend(UTTERANCE);

    // 막히자마자 남은 초는 서버가 준 Retry-After 그대로다(시계 단언 없음 — 폴백이면 "1초")
    expect(
      await screen.findByTestId('assistant-rate-limited')
    ).toHaveTextContent('2초', { exact: false });
    // 서버가 이미 기록한 턴이다 — 말풍선은 남고 입력은 복원하지 않는다(복원하면 같은 말이 두 번 나간다)
    expect(
      screen.getByTestId('assistant-user-bubble-pending')
    ).toBeOnTheScreen();
    expect(screen.getByTestId('assistant-input').props.value).toBe('');

    // Retry-After 뒤 막힘이 풀리면 [다시 보내기] 가 눌린다(실시간 대기 — 가짜 타이머는 MSW 비동기와 충돌)
    // 찾기는 act 밖에서 — act 안에서 기다리면 그동안의 상태 갱신이 act 끝까지 모여 영영 안 그려진다
    const resend = await screen.findByTestId(
      'assistant-resend',
      {},
      RATE_LIMIT_WAIT
    );
    await act(async () => {
      fireEvent.press(resend);
    });

    expect(
      await screen.findByTestId('assistant-proposal-apply')
    ).toBeOnTheScreen();
    expect(turnHits()).toBe(2);
    expect(turnBodies[1].clientTurnId).toBe(turnBodies[0].clientTurnId);
    expect(screen.queryByTestId('assistant-user-bubble-pending')).toBeNull();
  });

  it('T2 RATE_LIMITED — 말풍선을 거두고 입력을 돌려주며, 풀린 뒤 다시 보내면 새 clientTurnId', async () => {
    serveOpen();
    serveTurns(tooMany('RATE_LIMITED'), turnOk(proposalMessage('m-1')));
    renderPage();

    await typeAndSend(UTTERANCE);

    expect(
      await screen.findByTestId('assistant-rate-limited')
    ).toHaveTextContent('2초', { exact: false });
    // 서버가 턴을 기록하지 않았다 — 말풍선을 거두고 입력을 되돌린다
    expect(screen.queryByTestId('assistant-user-bubble-pending')).toBeNull();
    expect(screen.getByTestId('assistant-input').props.value).toBe(UTTERANCE);
    expect(screen.queryByTestId('assistant-resend')).toBeNull();

    // 막힘이 풀리면(Retry-After) 안내가 사라지고 보내기가 다시 열린다
    await waitFor(
      () =>
        expect(
          screen.queryByTestId('assistant-rate-limited')
        ).not.toBeOnTheScreen(),
      RATE_LIMIT_WAIT
    );
    await act(async () => {
      fireEvent.press(screen.getByTestId('assistant-send'));
    });

    expect(
      await screen.findByTestId('assistant-proposal-apply')
    ).toBeOnTheScreen();
    expect(turnHits()).toBe(2);
    expect(turnBodies[1].input).toEqual({ type: 'TEXT', text: UTTERANCE });
    expect(turnBodies[1].clientTurnId).not.toBe(turnBodies[0].clientTurnId);
  });
});

describe('도우미 시트 · 이력 (TRIP-1514 AC-2)', () => {
  it('H1 이력 보기 — 적용 기록(ACTION_LOG) 행과 다른 대화 목록이 나온다', async () => {
    const OTHER = '22222222-2222-2222-2222-222222222222';
    serveOpen(opened(sampleActionLogs(TRIP)), [
      { id: SESSION.id, tripId: TRIP, lastTurnAt: '2026-10-12T05:25:00Z' },
      {
        id: OTHER,
        tripId: '33333333-3333-3333-3333-333333333333',
        tripTitle: '제주 3박 4일',
        lastTurnAt: '2026-10-10T05:25:00Z',
      },
    ]);
    renderPage();

    fireEvent.press(await screen.findByTestId('assistant-history-toggle'));

    expect(await screen.findByTestId('assistant-history')).toBeOnTheScreen();
    expect(screen.getByTestId('assistant-history-row-log-1')).toBeOnTheScreen();
    expect(screen.getByTestId('assistant-history-row-log-2')).toBeOnTheScreen();
    // 지금 대화는 "다른 대화" 목록에서 빠진다
    expect(
      await screen.findByTestId(`assistant-history-session-${OTHER}`)
    ).toBeOnTheScreen();
    expect(
      screen.queryByTestId(`assistant-history-session-${SESSION.id}`)
    ).toBeNull();
    expect(log.hitsFor('GET', '/assistant/sessions')).toBeGreaterThanOrEqual(1);
    // 열기 응답이 메시지 캐시를 채워 둬서 같은 메시지를 또 받으러 가지 않는다
    expect(log.hitsFor('GET', '/messages')).toBe(0);
  });

  it('H2 어댑터 getMessages — before·limit 을 쿼리로 싣고 nextBefore 를 그대로 돌려준다', async () => {
    let seen: URL | null = null;
    server.use(
      http.get(
        `${BASE}/assistant/sessions/:sessionId/messages`,
        ({ request }) => {
          seen = new URL(request.url);
          return HttpResponse.json({
            messages: [userMessage('u-9', '이전 발화')],
            nextBefore: 'cursor-2',
          });
        }
      )
    );
    client = newTestQueryClient();

    const page = await assistantPort().getMessages(SESSION.id, {
      before: 'cursor-1',
      limit: 30,
    });

    expect(seen).not.toBeNull();
    expect((seen as unknown as URL).pathname).toBe(
      `/api/v1/assistant/sessions/${SESSION.id}/messages`
    );
    expect((seen as unknown as URL).searchParams.get('before')).toBe(
      'cursor-1'
    );
    expect((seen as unknown as URL).searchParams.get('limit')).toBe('30');
    expect(page.nextBefore).toBe('cursor-2');
    expect(page.messages.map((message) => message.id)).toEqual(['u-9']);
  });
});

/**
 * 🔴 TRIP-1757 · 이력 보기의 「이전 대화」 목록 불러오기 실패 (INV-4 · US-ASSIST-05 · BR-U8-18) — 지난 대화가 사라진 것처럼 비지 않게.
 *
 * 무엇을 보장하나(3동작 = 준비: `GET /assistant/sessions` 를 500·404·200 으로 → 실행: 이력 보기 열기·[다시 시도] → 단언: testID·요청 수):
 *  - AS-1  목록 GET 500 → 「이전 대화」 자리에 `assistant-history-sessions-error` + `-sessions-retry`, 대화 행은 없다.
 *  - AS-2  [다시 시도] → 목록 GET 1회 더. 재조회 중(v5 가 error 를 비워도 `errorUpdateCount`)에도 줄이 남고 버튼은 잠긴다. 200 이면 줄이 사라지고 행이 선다.
 *  - AS-3  200 `[]` 는 실패가 아니다(줄 없음). 목록을 받은 뒤 배경 재조회 500 도 줄 없음(받아 둔 행 유지).
 *  - AS-4  404 도 줄이 **선다** — 계약(openapi)에 404 가 없고 어댑터가 모든 실패를 `AssistantApiError('SERVER')` 로 접어 `isNotFound` 로 가를 수 없다.
 *  - AS-5  목록 실패는 로그 행·[대화 이어서]·CHAT 보기에 영향이 없다.
 * `renderPage()` 의 클라이언트는 `retry:false` 라 500 한 번이 곧 실패 확정이다(앱 전역 `retryUnlessNotFound` 의 약 7초 대기 없음).
 * 시트 실제 열림·딤은 jest 사각(6-b). (개념) `userEvent.press` = 실제 Pressability 경로.
 */
describe('도우미 시트 · 이력 — 이전 대화 목록 실패 (TRIP-1757)', () => {
  const ERROR = 'assistant-history-sessions-error';
  const RETRY = 'assistant-history-sessions-retry';
  const OTHER = '22222222-2222-2222-2222-222222222222';
  const OTHER_SESSION = {
    id: OTHER,
    tripId: '33333333-3333-3333-3333-333333333333',
    tripTitle: '제주 3박 4일',
    lastTurnAt: '2026-10-10T05:25:00Z',
  };
  const SESSIONS_GET = () => log.hitsFor('GET', '/assistant/sessions');
  const sessionsReply = (reply: () => Response | Promise<Response>) =>
    server.use(http.get(`${BASE}/assistant/sessions`, reply));
  const failWith = (code: number) => () =>
    HttpResponse.json({ error: { code: 'X', message: 'x' } }, { status: code });

  async function openHistory() {
    fireEvent.press(await screen.findByTestId('assistant-history-toggle'));
    await screen.findByTestId('assistant-history');
  }

  it('AS-1 목록 GET 500 → 줄과 [다시 시도]가 서고 대화 행은 없으며 로그 행은 그대로다', async () => {
    serveOpen(opened(sampleActionLogs(TRIP)));
    sessionsReply(failWith(500));
    renderPage();
    await openHistory();

    expect(await screen.findByTestId(ERROR)).toBeOnTheScreen();
    expect(screen.getByTestId(RETRY)).toBeOnTheScreen();
    expect(screen.queryByTestId(/^assistant-history-session-/)).toBeNull();
    expect(screen.getByTestId('assistant-history-row-log-1')).toBeOnTheScreen();
    expect(SESSIONS_GET()).toBe(1);
  });

  it('AS-2a [다시 시도] → 목록 GET 1회 더, 200 이면 줄이 사라지고 이전 대화 행이 선다', async () => {
    serveOpen(opened(sampleActionLogs(TRIP)));
    sessionsReply(failWith(500));
    renderPage();
    await openHistory();
    await screen.findByTestId(ERROR);

    sessionsReply(() => HttpResponse.json([OTHER_SESSION]));
    const user = userEvent.setup();
    await user.press(screen.getByTestId(RETRY));

    expect(
      await screen.findByTestId(`assistant-history-session-${OTHER}`)
    ).toBeOnTheScreen();
    expect(screen.queryByTestId(ERROR)).toBeNull();
    expect(SESSIONS_GET()).toBe(2);
  });

  it('AS-2b 재조회 응답을 붙잡는 동안에도 줄이 남고 [다시 시도]는 잠기며, 응답이 오면 사라진다 (v5 가 error 를 비워도)', async () => {
    serveOpen(opened(sampleActionLogs(TRIP)));
    sessionsReply(failWith(500));
    renderPage();
    await openHistory();
    await screen.findByTestId(ERROR);

    const held = holdResponse();
    sessionsReply(async () => {
      await held.gate;
      return HttpResponse.json([OTHER_SESSION]);
    });
    const user = userEvent.setup();
    await user.press(screen.getByTestId(RETRY));
    await waitFor(() => expect(SESSIONS_GET()).toBe(2));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    expect(screen.getByTestId(ERROR)).toBeOnTheScreen();
    expect(screen.getByTestId(RETRY)).toBeDisabled();

    await act(async () => held.release());
    await waitFor(() =>
      expect(screen.queryByTestId(ERROR)).not.toBeOnTheScreen()
    );
    expect(
      screen.getByTestId(`assistant-history-session-${OTHER}`)
    ).toBeOnTheScreen();
  });

  it('AS-3a 200 [] 는 실패가 아니다 — 줄이 없다', async () => {
    serveOpen(opened(sampleActionLogs(TRIP)), []);
    renderPage();
    await openHistory();

    await waitFor(() => expect(SESSIONS_GET()).toBe(1));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(screen.queryByTestId(ERROR)).toBeNull();
  });

  it('AS-3b 목록을 받은 뒤 배경 재조회만 500 이어도 줄이 없고 받아 둔 행이 남는다', async () => {
    serveOpen(opened(sampleActionLogs(TRIP)), [OTHER_SESSION]);
    renderPage();
    await openHistory();
    await screen.findByTestId(`assistant-history-session-${OTHER}`);

    sessionsReply(failWith(500));
    await act(async () => {
      await client.invalidateQueries({ queryKey: assistantKeys.sessions() });
    });
    // 앵커: 재조회가 실제로 나가 **실패로 끝났다**(요청 2회 + 쿼리 캐시: 실패 1회 누적·진행 중 아님). 이 앵커 뒤에야 화면이 그 실패를
    // 반영하므로(react-query 알림은 한 틱 뒤) 짧게 흘려보낸 다음 줄 부재를 본다 — 안 그러면 가드를 지워도 반영 전에 평가돼 green 이다(5-b W2).
    expect(SESSIONS_GET()).toBe(2);
    const state = client.getQueryState(assistantKeys.sessions());
    expect(state?.errorUpdateCount).toBe(1);
    expect(state?.fetchStatus).toBe('idle');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    expect(screen.queryByTestId(ERROR)).toBeNull();
    expect(
      screen.getByTestId(`assistant-history-session-${OTHER}`)
    ).toBeOnTheScreen();
  });

  it('AS-4 404 도 줄이 선다 — 계약에 404 가 없어 일반 실패와 같다', async () => {
    serveOpen(opened(sampleActionLogs(TRIP)));
    sessionsReply(failWith(404));
    renderPage();
    await openHistory();

    expect(await screen.findByTestId(ERROR)).toBeOnTheScreen();
    expect(screen.getByTestId(RETRY)).toBeOnTheScreen();
  });

  it('AS-5 목록이 실패해도 [대화 이어서] 로 CHAT 보기가 열리고 입력이 산다', async () => {
    serveOpen(opened(sampleActionLogs(TRIP)));
    sessionsReply(failWith(500));
    renderPage();
    await openHistory();
    await screen.findByTestId(ERROR);

    const user = userEvent.setup();
    await user.press(screen.getByTestId('assistant-history-continue'));

    expect(await screen.findByTestId('assistant-input')).toBeOnTheScreen();
    expect(screen.queryByTestId('assistant-history')).toBeNull();
    expect(screen.queryByTestId(ERROR)).toBeNull();
  });
});

// TRIP-1566 — 「일정 보기」(OPEN_ITINERARY)는 고정 라우트가 아니라, 누른 시점에 일정을 조회해 앱 공통 판정
// (resolveItineraryDestination → itineraryDestinationHref)으로 간다. 조회가 정착하기 전·비-404 실패에는 이동하지 않는다(INV-4).
describe('도우미 시트 · 일정 보기 목적지', () => {
  const ITINERARY_KEY = getGetTripsTripIdItineraryQueryKey(TRIP);
  const itineraryHits = () => log.hitsFor('GET', `/trips/${TRIP}/itinerary`);
  const CHECKING_TEXT = '일정을 확인하고 있어요';
  const FAILED_TEXT = '일정을 불러오지 못했어요. 다시 눌러 주세요';

  const greeting = () =>
    assistantSample('greeting', { id: 'm-greet', tripId: TRIP });

  /** 앱 기본 옵션(retry 켜짐)을 흉내 낸다 — 누름 조회가 retry:false 를 따로 주지 않으면 500 이 3번 나간다. 대기 1ms 라 느려지지 않는다. */
  const RETRYING = { retry: 2, retryDelay: 1 };

  async function openedPage(
    queryDefaults: Record<string, unknown> = {},
    messages: AssistantMessage[] = [greeting()]
  ) {
    serveOpen(opened(messages));
    renderPage(queryDefaults);
    await screen.findAllByTestId('assistant-next-action-OPEN_ITINERARY');
    return () =>
      screen.getAllByTestId('assistant-next-action-OPEN_ITINERARY')[0];
  }

  async function press(element: Parameters<typeof fireEvent.press>[0]) {
    await act(async () => {
      fireEvent.press(element);
    });
  }

  /** 일정 요청이 정착(성공)해 캐시에 들어갔고, 그 뒤 이어지는 마이크로태스크까지 흘렸다 — "안 갔다" 를 말하기 전의 앵커. */
  async function itineraryResponseConsumed() {
    await waitFor(() =>
      expect(client.getQueryState(ITINERARY_KEY)?.status).toBe('success')
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  it('O1 확정 일정이면 live 로 replace 한다(날짜와 무관) — 일정 화면(h16)으로 가지 않는다', async () => {
    serveItinerary(server, {
      itinerary: () => itinerary({ status: 'CONFIRMED' }),
    });
    const row = await openedPage();
    // 앵커 — 눌러 보기 전엔 요청도 이동도 없다
    expect(itineraryHits()).toBe(0);
    expect(mockReplace).not.toHaveBeenCalled();

    await press(row());

    await waitFor(() => expect(mockReplace).toHaveBeenCalledTimes(1));
    expect(mockReplace).toHaveBeenCalledWith(`/trips/${TRIP}/live`);
    expect(itineraryHits()).toBe(1);
    expect(mockBack).not.toHaveBeenCalled();
  });

  it('O2 일정이 아직 없으면(404) 생성 방식 고르기(method) 로 replace 한다', async () => {
    serveItinerary(server, {
      itinerary: () =>
        HttpResponse.json(
          { error: { code: 'NOT_FOUND', message: '일정 없음' } },
          { status: 404 }
        ),
    });
    const row = await openedPage(RETRYING);

    await press(row());

    await waitFor(() => expect(mockReplace).toHaveBeenCalledTimes(1));
    expect(mockReplace).toHaveBeenCalledWith(`/trips/${TRIP}/itinerary/method`);
    // 404 는 "없다"는 답이라 실패 안내를 띄우지 않는다
    expect(screen.queryByTestId('assistant-itinerary-failed')).toBeNull();
  });

  // 판정 표 전수는 features/itinerary 의 itineraryDestination.test 가 잠근다 — 여기는 시트가 그 판정·조립기를
  // 실제로 거쳐 가는지(자기 표를 따로 갖지 않는지) 대표 두 건으로만 본다. live·method 는 위 O1·O2.
  it.each([
    [
      '초안(COMPLETE·미확정) → draft',
      () => itinerary(),
      `/trips/${TRIP}/itinerary/draft`,
    ],
    [
      '같이 짜기 생성 중(PARTIAL+CO_PLAN) → 첫 비고정 슬롯 키(# 는 인코딩)로 copick',
      () =>
        itinerary({
          generationState: 'PARTIAL',
          generationMode: 'CO_PLAN',
          days: [
            day('2026-06-10', [
              slot('poi-fixed', { isFixed: true }),
              slot('poi-open'),
            ]),
          ],
        }),
      `/trips/${TRIP}/itinerary/copick/${encodeURIComponent('2026-06-10#poi-open')}`,
    ],
  ])('O3 %s', async (_label, body, href) => {
    serveItinerary(server, { itinerary: body });
    const row = await openedPage();

    await press(row());

    await waitFor(() => expect(mockReplace).toHaveBeenCalledTimes(1));
    expect(mockReplace).toHaveBeenCalledWith(href);
  });

  it('O4 조회 중에는 이동하지 않고 상태 줄을 보이며, 응답이 오면 그 결과로 이동한다', async () => {
    const held = holdResponse();
    serveItinerary(server, {
      itinerary: async () => {
        await held.gate;
        return itinerary({ status: 'CONFIRMED' });
      },
    });
    const row = await openedPage();
    // 앵커 — 누르기 전엔 상태 줄이 없다
    expect(screen.queryByTestId('assistant-itinerary-checking')).toBeNull();

    await press(row());

    // 요청이 서버에 닿았는데(응답은 보류) 이동은 없다 — 상태 줄은 정확히 이 문구다(완전 일치)
    await waitFor(() => expect(itineraryHits()).toBe(1));
    expect(
      await screen.findByTestId('assistant-itinerary-checking')
    ).toHaveTextContent(CHECKING_TEXT);
    expect(mockReplace).not.toHaveBeenCalled();
    expect(screen.queryByTestId('assistant-itinerary-failed')).toBeNull();

    held.release();

    await waitFor(() => expect(mockReplace).toHaveBeenCalledTimes(1));
    expect(mockReplace).toHaveBeenCalledWith(`/trips/${TRIP}/live`);
  });

  it.each([
    ['서버 오류(500)', () => new HttpResponse(null, { status: 500 })],
    ['네트워크 오류', () => HttpResponse.error()],
  ])(
    'O5 %s 면 이동하지 않고 안내를 보이며(시트는 열린 채, 재시도 없음), 다시 누르면 다시 조회해 이동한다',
    async (_label, failure) => {
      let calls = 0;
      serveItinerary(server, {
        itinerary: () => {
          calls += 1;
          return calls === 1 ? failure() : itinerary({ status: 'CONFIRMED' });
        },
      });
      // retry 가 켜진 앱 기본 옵션 아래 — 누름 조회가 retry:false 가 아니면 첫 실패 뒤 1ms 간격으로 더 나간다
      const row = await openedPage(RETRYING);
      expect(screen.queryByTestId('assistant-itinerary-failed')).toBeNull();

      await press(row());

      expect(
        await screen.findByTestId('assistant-itinerary-failed')
      ).toHaveTextContent(FAILED_TEXT);
      expect(mockReplace).not.toHaveBeenCalled();
      // 시트는 열려 있다 — 닫지도 않았고 입력도 그대로 있다
      expect(mockBack).not.toHaveBeenCalled();
      expect(screen.getByTestId('assistant-input')).toBeOnTheScreen();
      // 확인 중 줄이 안내 줄과 겹쳐 남지 않는다
      expect(screen.queryByTestId('assistant-itinerary-checking')).toBeNull();
      // 자동 재시도 없음 — 시간이 흘러도 요청은 한 번뿐이다(retry:false + 자동 재누름 없음)
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      expect(itineraryHits()).toBe(1);

      await press(row());

      await waitFor(() => expect(mockReplace).toHaveBeenCalledTimes(1));
      expect(mockReplace).toHaveBeenCalledWith(`/trips/${TRIP}/live`);
      expect(itineraryHits()).toBe(2);
      expect(screen.queryByTestId('assistant-itinerary-failed')).toBeNull();
    }
  );

  it('O6 조회 중 연타해도 일정 요청 1회·이동 1회다', async () => {
    const held = holdResponse();
    serveItinerary(server, {
      itinerary: async () => {
        await held.gate;
        return itinerary({ status: 'CONFIRMED' });
      },
    });
    const row = await openedPage();

    await press(row());
    await waitFor(() => expect(itineraryHits()).toBe(1));
    await press(row());
    await press(row());
    expect(mockReplace).not.toHaveBeenCalled();

    held.release();

    await waitFor(() => expect(mockReplace).toHaveBeenCalledTimes(1));
    await itineraryResponseConsumed();
    expect(mockReplace).toHaveBeenCalledTimes(1);
    expect(itineraryHits()).toBe(1);
  });

  it('O7 조회 중 ✕ 로 닫으면(닫힘은 막히지 않는다) 늦게 온 응답에도 이동하지 않는다', async () => {
    const held = holdResponse();
    serveItinerary(server, {
      itinerary: async () => {
        await held.gate;
        return itinerary({ status: 'CONFIRMED' });
      },
    });
    const row = await openedPage();

    await press(row());
    await waitFor(() => expect(itineraryHits()).toBe(1));
    await press(screen.getByTestId('assistant-sheet-close'));
    // 앵커 — 확인 중에도 닫기는 동작한다(두 잠금이 한 ref 로 합쳐졌다면 여기서 0)
    expect(mockBack).toHaveBeenCalledTimes(1);

    held.release();
    await itineraryResponseConsumed();

    expect(mockReplace).not.toHaveBeenCalled();
  });

  it('O8 제안을 적용한 뒤에는 신선해 보이는 캐시를 믿지 않고 다시 조회한다(방금 적용한 일정으로 간다)', async () => {
    // 앱 기본처럼 일정 캐시가 신선한 동안은 재조회하지 않는다 — 캐시엔 적용 전(미확정) 일정이 들어 있다
    serveItinerary(server, {
      itinerary: () => itinerary({ status: 'CONFIRMED' }),
    });
    server.use(
      http.post(`${BASE}/assistant/proposals/:proposalId/apply`, () =>
        HttpResponse.json({
          proposal: { id: 'proposal-m-1', status: 'APPLIED' },
          messages: sampleActionLogs(TRIP).slice(1),
        })
      )
    );
    await openedPage({ staleTime: 60_000 }, [
      greeting(),
      proposalMessage('m-1'),
    ]);
    client.setQueryData(ITINERARY_KEY, itinerary());
    expect(client.getQueryState(ITINERARY_KEY)?.isInvalidated).toBe(false);

    await press(await screen.findByTestId('assistant-proposal-apply'));
    expect(await screen.findByText('적용했어요')).toBeOnTheScreen();
    expect(client.getQueryState(ITINERARY_KEY)?.isInvalidated).toBe(true);
    expect(itineraryHits()).toBe(0);

    await press(
      (await screen.findAllByTestId('assistant-next-action-OPEN_ITINERARY'))[0]
    );

    await waitFor(() => expect(mockReplace).toHaveBeenCalledTimes(1));
    expect(itineraryHits()).toBe(1);
    expect(mockReplace).toHaveBeenCalledWith(`/trips/${TRIP}/live`);
  });
  // TRIP-1565 R-A — push 갈래(상세)가 시트 위에 쌓이는 동안 늦게 끝난 일정 조회의 replace 가 "맨 위 화면"인 상세를 갈아치우면
  // 스택이 어긋난다. 그래서 일정 확인 중에는 push 갈래를 받지 않는다.
  describe('일정 확인과 push 갈래 (TRIP-1565)', () => {
    const placeInfo = (): AssistantMessage => ({
      id: 'm-place',
      role: 'ASSISTANT',
      kind: 'INFO',
      text: '장소 정보예요.',
      payload: {
        infoKind: 'PLACE',
        title: '이름',
        rows: [{ label: '영업', value: '매일' }],
      },
      nextActions: [
        { type: 'OPEN_PLACE', label: '장소 보기', params: { poiId: 'poi-a' } },
      ],
      createdAt: '2026-10-22T00:00:00.000Z',
    });
    const placeRow = () =>
      within(screen.getByTestId('assistant-message-m-place')).getByTestId(
        'assistant-next-action-OPEN_PLACE'
      );

    it('O9 일정 확인 중에 장소 보기(push 갈래)를 누르면 무시되고, 확인이 끝나면 replace 는 일정 목적지로 정확히 1회다', async () => {
      const held = holdResponse();
      serveItinerary(server, {
        itinerary: async () => {
          await held.gate;
          return itinerary({ status: 'CONFIRMED' });
        },
      });
      const row = await openedPage({}, [greeting(), placeInfo()]);

      await press(row());
      await waitFor(() => expect(itineraryHits()).toBe(1));
      // 앵커 — 지금은 확인 중이다(이 상태에서 누른 것만 의미가 있다)
      expect(
        await screen.findByTestId('assistant-itinerary-checking')
      ).toBeOnTheScreen();

      await press(placeRow());

      expect(mockPush).not.toHaveBeenCalled();
      expect(mockReplace).not.toHaveBeenCalled();

      held.release();

      await waitFor(() => expect(mockReplace).toHaveBeenCalledTimes(1));
      expect(mockReplace).toHaveBeenCalledWith(`/trips/${TRIP}/live`);
      await itineraryResponseConsumed();
      expect(mockPush).not.toHaveBeenCalled();
    });

    it('O10 (O9 의 앵커) 일정 확인이 실패로 끝난 뒤에는 장소 보기가 다시 눌려 push 된다 — 확인 중 무시가 영구 잠금이 아니다', async () => {
      serveItinerary(server, {
        itinerary: () => new HttpResponse(null, { status: 500 }),
      });
      const row = await openedPage({}, [greeting(), placeInfo()]);

      await press(row());
      await screen.findByTestId('assistant-itinerary-failed');
      // 앵커 — 확인이 끝났다(확인 중 줄 없음)
      expect(screen.queryByTestId('assistant-itinerary-checking')).toBeNull();

      await press(placeRow());

      expect(mockPush.mock.calls).toEqual([['/explore/places/poi-a']]);
      expect(mockReplace).not.toHaveBeenCalled();
    });
  });
});

// O-U8-5(2026-10-20 "싣는다") · 서버 PR #1860 — 턴 본문 선택 칸 `deviceLocation{lat,lng}`. 서버 위치 동의(legalConsent)가 켜졌을 때만
// 마운트 때 한 번 읽어 두고, 보내는 턴마다 그 순간 쥔 값을 싣는다. 동의 꺼짐·모름·위치 없음이면 칸 자체가 없고, 위치를 기다리지 않는다.
describe('도우미 시트 · 현재 위치 싣기', () => {
  const CONSENT_KEY = getGetMeLocationConsentQueryKey();
  // lat ≠ lng — 축이 뒤바뀌면 잡힌다(부산 해운대).
  const HERE = { lat: 35.1587, lng: 129.1604 };
  const WEATHER_Q = '오늘 날씨 어때';
  const answered = () =>
    turnOk(assistantSample('weather', { id: 'm-weather', tripId: TRIP }));

  // 호출을 그대로 통과시키는 엿보기 — 직렬화 전 요청 객체라 `deviceLocation: undefined` 같은 빈 키까지 보인다
  // (MSW 가 받는 JSON 에선 axios 직렬화가 undefined 키를 지워 못 본다).
  let sendTurnSpy: jest.SpyInstance;
  beforeEach(() => {
    sendTurnSpy = jest.spyOn(assistantPort(), 'sendTurn');
  });
  afterEach(() => sendTurnSpy.mockRestore());

  /** n번째(0부터) 턴 요청 — 어댑터에 넘어간 그대로. */
  const sent = (n: number) => sendTurnSpy.mock.calls[n][1];

  const flush = () =>
    act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

  /** 위치 읽기가 1번 시작됐고 그 결과가 훅에 들어갈 때까지 흘렸다 — 보내기 전 앵커. */
  async function positionRead() {
    await waitFor(() =>
      expect(mockReadDevicePosition).toHaveBeenCalledTimes(1)
    );
    await flush();
  }

  /** 동의 답(성공, 또는 첫 실패)이 훅에 왔다 — "안 읽었다"를 말하기 전의 앵커. */
  async function consentAnswered() {
    await waitFor(() => {
      const state = client.getQueryState(CONSENT_KEY);
      const answered =
        state?.status === 'success' || (state?.fetchFailureCount ?? 0) > 0;
      // 실패 문구가 지금 상태를 말하게 — 동의 조회가 아예 없으면 '조회 없음'
      expect(answered ? '답 옴' : (state?.status ?? '조회 없음')).toBe('답 옴');
    });
    await flush();
  }

  /** 보내고, 그 턴이 서버에 닿아 응답까지 끝났다(보내기 버튼이 `assistant-send` 로 돌아옴). */
  async function sendAndSettle(text: string, hits: number) {
    await typeAndSend(text);
    await waitFor(() => expect(turnHits()).toBe(hits));
    await screen.findByTestId('assistant-send');
  }

  function openedWithoutTrip(): OpenSessionResponse {
    return {
      session: sampleSession(null),
      messages: [],
      quickReplies: startQuickReplies(false),
      nextBefore: null,
    };
  }

  it.each<
    [
      string,
      { surface: AssistantSurface; tripId?: string },
      () => OpenSessionResponse,
    ]
  >([
    ['일정 화면(여행 있음)', { surface: 'ITINERARY', tripId: TRIP }, opened],
    ['홈(여행 없음 — 운영 사건 자리)', { surface: 'HOME' }, openedWithoutTrip],
  ])(
    'L1 %s — 동의가 켜졌고 단말 위치가 있으면 턴 본문에 deviceLocation 으로 그 좌표를 싣는다 (AC1)',
    async (_label, props, open) => {
      serveConsent(true);
      mockReadDevicePosition.mockResolvedValue(HERE);
      serveOpen(open());
      serveTurns(answered());
      renderPage({}, props);
      await positionRead();

      await sendAndSettle(WEATHER_Q, 1);

      expect(sent(0)).toHaveProperty('deviceLocation', HERE);
      // 어댑터가 그대로 HTTP 로 내보낸다 — 서버가 받은 JSON 에도 같은 좌표, 나머지 칸은 종전대로
      expect(turnBodies[0]).toHaveProperty('deviceLocation', HERE);
      expect(turnBodies[0]).toMatchObject({
        input: { type: 'TEXT', text: WEATHER_Q },
        screen: { surface: props.surface },
      });
    }
  );

  it.each([
    ['동의 꺼짐(미러는 GRANTED)', () => serveConsent(false)],
    [
      '동의 조회 실패(500)',
      () =>
        server.use(
          http.get(
            `${API_BASE}/me/location-consent`,
            () => new HttpResponse(null, { status: 500 })
          )
        ),
    ],
  ])(
    'L2 %s — 위치를 읽지 않고, 턴 본문에 deviceLocation 키 자체가 없다 (AC2)',
    async (_label, serve) => {
      serve();
      serveOpen();
      serveTurns(answered());
      renderPage();
      await consentAnswered();

      await sendAndSettle(WEATHER_Q, 1);

      expect(mockReadDevicePosition).not.toHaveBeenCalled();
      expect(sent(0)).not.toHaveProperty('deviceLocation');
    }
  );

  it('L3 동의 조회 중에는 위치를 읽지 않고 키 없이 보낸다 — 동의가 켜짐으로 도착하면 그때 한 번 읽는다 (AC2)', async () => {
    const held = holdResponse();
    server.use(
      http.get(`${API_BASE}/me/location-consent`, async () => {
        await held.gate;
        return HttpResponse.json({
          osPermissionMirror: 'GRANTED',
          legalConsent: true,
        });
      })
    );
    mockReadDevicePosition.mockResolvedValue(HERE);
    serveOpen();
    serveTurns(answered());
    renderPage();
    // 앵커 — 동의 요청이 서버에 닿았고 응답은 붙잡혀 있다(지금은 "조회 중")
    await waitFor(() =>
      expect(log.hitsFor('GET', '/me/location-consent')).toBe(1)
    );

    await sendAndSettle(WEATHER_Q, 1);

    expect(sent(0)).not.toHaveProperty('deviceLocation');
    expect(mockReadDevicePosition).not.toHaveBeenCalled();

    held.release();

    // 짝 — 위 0회가 "아예 안 읽는 구현"의 공허 통과가 아니다
    await waitFor(() =>
      expect(mockReadDevicePosition).toHaveBeenCalledTimes(1)
    );
  });

  it('L4 동의가 켜졌어도 단말 위치가 없으면(권한 없음·측위 실패 = null) 키 자체가 없고, 보낼 때 다시 읽지도 않는다 (AC3)', async () => {
    serveConsent(true);
    // 위치 목 기본값이 null 이다(파일 최상위 beforeEach)
    serveOpen();
    serveTurns(answered());
    renderPage();
    await positionRead();

    await sendAndSettle(WEATHER_Q, 1);

    expect(sent(0)).not.toHaveProperty('deviceLocation');
    expect(mockReadDevicePosition).toHaveBeenCalledTimes(1);
  });

  it('L5 실패 뒤 [다시 보내기]와 다음 턴까지 세 번 보내도 위치는 마운트 때 한 번만 읽고, 세 본문 모두 같은 좌표를 싣는다 (AC4)', async () => {
    serveConsent(true);
    mockReadDevicePosition.mockResolvedValue(HERE);
    serveOpen();
    serveTurns(() => new HttpResponse(null, { status: 500 }), answered());
    renderPage();
    await positionRead();

    await sendAndSettle(WEATHER_Q, 1);
    // 찾기는 act 밖에서(T1 과 같은 이유)
    const resend = await screen.findByTestId('assistant-resend');
    await act(async () => {
      fireEvent.press(resend);
    });
    await waitFor(() => expect(turnHits()).toBe(2));
    await screen.findByTestId('assistant-send');
    await sendAndSettle('내일은?', 3);

    expect(mockReadDevicePosition).toHaveBeenCalledTimes(1);
    expect(sendTurnSpy).toHaveBeenCalledTimes(3);
    for (const n of [0, 1, 2]) {
      expect(sent(n)).toHaveProperty('deviceLocation', HERE);
    }
    // 둘째는 [다시 보내기] 길(같은 턴 id), 셋째는 새 턴(새 id)이다
    expect(sent(1).clientTurnId).toBe(sent(0).clientTurnId);
    expect(sent(2).clientTurnId).not.toBe(sent(0).clientTurnId);
  });

  it('L6 위치가 아직 안 왔으면 기다리지 않고 그 턴은 키 없이 누른 자리에서 바로 보낸다 — 늦게 온 좌표는 다음 보내기([다시 보내기] 포함)부터 싣는다 (AC5)', async () => {
    const held = holdResponse();
    serveConsent(true);
    // 풀기 전엔 끝나지 않는 측위
    mockReadDevicePosition.mockReturnValue(held.gate.then(() => HERE));
    serveOpen();
    serveTurns(() => new HttpResponse(null, { status: 500 }), answered());
    renderPage();
    // 앵커 — 측위가 시작됐고 아직 진행 중이다
    await waitFor(() =>
      expect(mockReadDevicePosition).toHaveBeenCalledTimes(1)
    );

    await typeAndSend(WEATHER_Q);

    // 누른 act 안에서 이미 어댑터에 닿았다 — 위치를 기다리는(타이머) 구현이면 여기서 0
    expect(sendTurnSpy).toHaveBeenCalledTimes(1);
    expect(sent(0)).not.toHaveProperty('deviceLocation');
    await waitFor(() => expect(turnHits()).toBe(1));

    held.release();
    await flush();
    // 첫 턴은 서버 오류로 끝났다 — 같은 턴을 다시 보낸다
    const resend = await screen.findByTestId('assistant-resend');
    await act(async () => {
      fireEvent.press(resend);
    });
    await waitFor(() => expect(turnHits()).toBe(2));

    // 다시 보낼 때는 그 순간 쥔 값을 싣는다 — 첫 시도 때 만든 본문을 그대로 재사용하면 여기서 키가 없다
    expect(sent(1).clientTurnId).toBe(sent(0).clientTurnId);
    expect(sent(1)).toHaveProperty('deviceLocation', HERE);
    expect(mockReadDevicePosition).toHaveBeenCalledTimes(1);
  });

  // 웹 위치 묻기(2026-11-08 · O-U8-5 웹 예외) — 브라우저 권한은 출처별이라 폰에서 가입한 사람은 웹에서 한 번도 안 물어졌다.
  // 웹 · 동의 켜짐 · 실을 위치 없음 · 이 마운트에서 아직 안 물음 · 보내는 글자에 「날씨」 — 전부 참일 때만 `{ ask: true }` 로 한 번 묻고
  // 답을 기다렸다가 싣는다(잠금·낙관 말풍선이 먼저). 위 L1~L6 은 jest-expo 기본 `Platform.OS === 'ios'` 라 네이티브 경로다.
  describe('웹 · 날씨를 처음 물으면 위치 권한을 한 번 묻는다', () => {
    type Here = { lat: number; lng: number } | null;
    // 수원 — 운영 사건 자리. 마운트 좌표(HERE, 부산)와 달라 어느 경로의 좌표가 실렸는지 갈린다.
    const ASKED = { lat: 37.2636, lng: 127.0286 };

    // jest 설정에 restoreMocks 가 없다 — 되돌리지 않으면 뒤 테스트까지 그 플랫폼으로 돈다.
    let restoreOS: (() => void) | undefined;
    afterEach(() => {
      restoreOS?.();
      restoreOS = undefined;
    });
    function setOS(os: typeof Platform.OS) {
      const replaced = jest.replaceProperty(Platform, 'OS', os);
      restoreOS = () => replaced.restore();
    }

    /** 마운트 때 읽기(인자 없음)와 묻기(`{ ask: true }`)에 따로 답한다 — 값 또는 붙잡아 둔 약속. */
    function answerPosition(
      mount: Here | Promise<Here>,
      ask: Here | Promise<Here>
    ) {
      mockReadDevicePosition.mockImplementation((options?: { ask?: boolean }) =>
        Promise.resolve(options?.ask ? ask : mount)
      );
    }
    const askCalls = () =>
      mockReadDevicePosition.mock.calls.filter(
        ([options]) => options?.ask === true
      ).length;
    const mountCalls = () =>
      mockReadDevicePosition.mock.calls.filter(([options]) => !options?.ask)
        .length;

    /** 플랫폼·동의 켜짐·열기·턴 핸들러를 깔고 그린 뒤, 마운트 때 읽기가 훅에 들어갈 때까지 흘린다. */
    async function renderOn(
      os: typeof Platform.OS,
      mount: Here | Promise<Here>,
      ask: Here | Promise<Here>
    ) {
      setOS(os);
      serveConsent(true);
      answerPosition(mount, ask);
      serveOpen();
      serveTurns(answered());
      renderPage();
      await positionRead();
    }

    it('W1 TEXT 에 「날씨」가 있으면 한 번 묻고, 받은 좌표를 그 턴의 deviceLocation 으로 싣는다 (AC1·AC2)', async () => {
      await renderOn('web', null, ASKED);

      await sendAndSettle(WEATHER_Q, 1);

      expect(askCalls()).toBe(1);
      expect(sent(0)).toHaveProperty('deviceLocation', ASKED);
      expect(turnBodies[0]).toHaveProperty('deviceLocation', ASKED);
      expect(turnBodies[0]).toMatchObject({
        input: { type: 'TEXT', text: WEATHER_Q },
      });
    });

    it('W2 quick reply 「오늘 날씨」(ACTION — 입력엔 글자 없음)도 라벨로 판정해 묻고 싣는다 (AC1·AC2)', async () => {
      await renderOn('web', null, ASKED);
      // TRIP-1567 — 시작 quick reply 는 칩 안에 접혀 있다
      fireEvent.press(await screen.findByTestId('assistant-context-chip'));
      const weatherChip = screen.getByTestId(
        'assistant-quick-reply-qr-weather'
      );
      expect(weatherChip).toHaveTextContent('오늘 날씨');

      await act(async () => {
        fireEvent.press(weatherChip);
      });
      await waitFor(() => expect(turnHits()).toBe(1));
      await screen.findByTestId('assistant-send');

      expect(askCalls()).toBe(1);
      expect(turnBodies[0]).toMatchObject({
        input: { type: 'ACTION', quickReplyId: 'qr-weather' },
        deviceLocation: ASKED,
      });
    });

    it('W3 묻기가 null(거부·무응답·실패)이면 그 턴은 위치 없이 그대로 나간다 (AC2 · INV-4)', async () => {
      await renderOn('web', null, null);

      await sendAndSettle(WEATHER_Q, 1);

      expect(askCalls()).toBe(1);
      expect(sendTurnSpy).toHaveBeenCalledTimes(1);
      expect(sent(0)).not.toHaveProperty('deviceLocation');
    });

    it('W4 묻는 동안 말풍선·보내는 중 표시가 먼저 뜨고 요청은 답을 기다린다 — 같은 틱에 두 번 눌러도 묻기·턴은 1번 (AC2·AC6)', async () => {
      const held = holdResponse();
      await renderOn(
        'web',
        null,
        held.gate.then(() => ASKED)
      );
      fireEvent.changeText(
        await screen.findByTestId('assistant-input'),
        WEATHER_Q
      );
      const send = screen.getByTestId('assistant-send');

      // 두 번째 누름은 다시 그려지기 전의 핸들러로 훅까지 간다 — 화면 비활성이 아니라 훅 잠금이 막아야 1번
      await act(async () => {
        fireEvent.press(send);
        fireEvent.press(send);
      });

      expect(askCalls()).toBe(1);
      expect(sendTurnSpy).not.toHaveBeenCalled();
      expect(
        screen.getByTestId('assistant-user-bubble-pending')
      ).toHaveTextContent(WEATHER_Q, { exact: false });
      expect(screen.getByTestId('assistant-progress')).toBeOnTheScreen();

      held.release();
      await waitFor(() => expect(turnHits()).toBe(1));
      await screen.findByTestId('assistant-send');

      expect(sendTurnSpy).toHaveBeenCalledTimes(1);
      expect(sent(0)).toHaveProperty('deviceLocation', ASKED);
    });

    it('W5 같은 마운트에서 두 번 묻지 않는다 — 첫 묻기가 null 이면 다음 날씨 턴은 묻지 않고 바로 위치 없이 나간다 (AC5)', async () => {
      await renderOn('web', null, null);
      await sendAndSettle(WEATHER_Q, 1);
      expect(askCalls()).toBe(1);

      await typeAndSend('내일 날씨는?');

      // 누른 act 안에서 이미 어댑터에 닿았다 — 다시 묻고 기다리는 구현이면 여기서 1
      expect(sendTurnSpy).toHaveBeenCalledTimes(2);
      expect(sent(1)).not.toHaveProperty('deviceLocation');
      expect(askCalls()).toBe(1);
      await waitFor(() => expect(turnHits()).toBe(2));
    });

    it('W6 묻기로 받은 좌표는 다음 턴(날씨 아님)에도 싣고, 다시 묻지 않는다 (AC5 · seed D5)', async () => {
      await renderOn('web', null, ASKED);
      await sendAndSettle(WEATHER_Q, 1);

      await sendAndSettle('내일은?', 2);

      expect(askCalls()).toBe(1);
      expect(sent(1)).toHaveProperty('deviceLocation', ASKED);
    });

    it('W7 「날씨」가 없는 턴은 묻지 않고 누른 자리에서 바로 위치 없이 보낸다 (AC7)', async () => {
      await renderOn('web', null, ASKED);

      await typeAndSend(UTTERANCE);

      expect(sendTurnSpy).toHaveBeenCalledTimes(1);
      expect(sent(0)).not.toHaveProperty('deviceLocation');
      expect(askCalls()).toBe(0);
      await waitFor(() => expect(turnHits()).toBe(1));
    });

    it('W8 동의가 꺼져 있으면 웹·날씨여도 위치를 읽지도 묻지도 않는다 (AC1·AC7)', async () => {
      setOS('web');
      serveConsent(false);
      answerPosition(null, ASKED);
      serveOpen();
      serveTurns(answered());
      renderPage();
      await consentAnswered();

      await sendAndSettle(WEATHER_Q, 1);

      expect(mockReadDevicePosition).not.toHaveBeenCalled();
      expect(sent(0)).not.toHaveProperty('deviceLocation');
    });

    it('W9 마운트 때 이미 위치를 읽었으면 묻지 않고 그 좌표를 싣는다 (AC1·AC7)', async () => {
      await renderOn('web', HERE, ASKED);

      await sendAndSettle(WEATHER_Q, 1);

      expect(askCalls()).toBe(0);
      expect(sent(0)).toHaveProperty('deviceLocation', HERE);
    });

    it.each(['ios', 'android'] as const)(
      'W10 %s 는 날씨 턴이어도 묻지 않고 기다리지 않는다 (AC7 · seed D1)',
      async (os) => {
        await renderOn(os, null, ASKED);

        await typeAndSend(WEATHER_Q);

        expect(sendTurnSpy).toHaveBeenCalledTimes(1);
        expect(sent(0)).not.toHaveProperty('deviceLocation');
        expect(askCalls()).toBe(0);
        await waitFor(() => expect(turnHits()).toBe(1));
      }
    );

    it('W11 묻는 동안 [대기 취소] → 서버에 닿지 않고 [다시 보내기]로 끝나며, 다시 보내면 묻지 않고 받은 좌표를 싣는다 (AC5·AC6 · seed D5·D6)', async () => {
      const held = holdResponse();
      await renderOn(
        'web',
        null,
        held.gate.then(() => ASKED)
      );
      await typeAndSend(WEATHER_Q);
      expect(askCalls()).toBe(1);

      await act(async () => {
        fireEvent.press(screen.getByTestId('assistant-progress-cancel'));
      });
      // 권한 창이 아직 떠 있어도(묻기 미결) 취소는 바로 먹는다 — 진행 줄이 걷히고 [다시 보내기]가 뜬다(03b 경고-1)
      const resend = await screen.findByTestId('assistant-resend');
      expect(screen.queryByTestId('assistant-progress')).toBeNull();
      // 늦게 온 답의 좌표는 담아 둔다 — 아래 [다시 보내기]가 싣는다
      await act(async () => held.release());

      // 취소한 턴은 서버에 닿지 않는다 — 다시 보내기 요청은 엿보기 순번이 아니라 서버 JSON 으로 본다
      expect(turnHits()).toBe(0);

      await act(async () => {
        fireEvent.press(resend);
      });
      await waitFor(() => expect(turnHits()).toBe(1));

      expect(turnBodies[0]).toHaveProperty('deviceLocation', ASKED);
      expect(askCalls()).toBe(1);
    });

    it('W13 묻는 동안 시트를 닫으면 답이 와도 그 턴은 서버로 나가지 않는다 (03b 경고-2 · 대기 중 언마운트)', async () => {
      // 준비: 웹·동의 켜짐·마운트 위치 없음, 묻기는 풀기 전까지 끝나지 않는다
      const held = holdResponse();
      await renderOn(
        'web',
        null,
        held.gate.then(() => ASKED)
      );
      await typeAndSend(WEATHER_Q);
      expect(askCalls()).toBe(1);

      // 실행: 권한 창이 떠 있는 동안 시트를 닫고, 그 뒤에 답이 온다
      screen.unmount();
      held.release();
      await new Promise((resolve) => setTimeout(resolve, 300));

      // 단언: 닫힌 뒤에 새 요청이 시작되지 않는다
      expect(turnHits()).toBe(0);
    });

    it('W12 「한 번」은 마운트마다다 — 시트를 닫았다 다시 열면 다시 묻는다 (AC5 · seed D3)', async () => {
      await renderOn('web', null, null);
      await sendAndSettle(WEATHER_Q, 1);
      expect(askCalls()).toBe(1);

      screen.unmount();
      // renderPage 가 client 를 갈아 끼운다 — 옛 client 는 파일 afterEach 가 못 비운다
      client.clear();
      renderPage();
      // 둘째 마운트의 마운트 읽기(인자 없는 호출 누적 2번)가 훅에 들어갈 때까지
      await waitFor(() => expect(mountCalls()).toBe(2));
      await flush();
      await sendAndSettle(WEATHER_Q, 2);

      expect(askCalls()).toBe(2);
    });
  });
});
