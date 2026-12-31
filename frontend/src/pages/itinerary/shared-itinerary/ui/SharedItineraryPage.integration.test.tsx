import { focusManager } from '@tanstack/react-query';
import * as Linking from 'expo-linking';
import { http, HttpResponse } from 'msw';
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react-native';

import { server } from '@/mocks/server';
import { resetPressGuard } from '@/shared/lib/pressGuard';
import type { SharedItinerary } from '@/shared/api/index.schemas';
import { clearAccessToken, setAccessToken } from '@/shared/api/tokenManager';
import { BASE } from '@/test-support/apiBase';
import { createGcZeroWrapper } from '@/test-support/queryRender';

import { SharedItineraryPage } from '..';

/**
 * 공유 일정 열람(비로그인) — 공개 응답이 화면에 그려지는 모양과 그 바깥 행동.
 *
 * 보장하는 것:
 *  - 라벨·`N일차`·슬롯(시각 범위·이름·분류·거리 문자열)이 보이고, 달력 날짜(YYYY-MM-DD)·소요시간 문구는 어디에도 없다(INV-3).
 *  - 인기 숙소가 비면 줄이 숨고, 있으면 카드 → 제휴 고지 시트 → 아웃바운드 URL 에 `src=share` 가 실린다.
 *  - 404 는 "링크가 없거나 공유가 중단됐어요", 그 밖 실패는 재시도 가능한 얼굴이다(INV-4).
 *  - URL 의 src·utm_* 가 그대로 `GET /shared/{token}` 쿼리가 된다.
 *  - 비로그인에서만 '내 걸로 복사' 가 있고 로그인(토큰을 쿼리로 실어)으로 보낸다.
 */

jest.mock('expo-router', () =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('@/test-support/expoRouterMock').createExpoRouterMock({
    useRouter: ['push', 'replace', 'back', 'canGoBack'],
    router: ['push', 'replace', 'back'],
  })
);
// `Head` 는 웹에서만 그린다(네이티브 jest 에선 안 그려진다) — 모듈 로드만 막는다.
jest.mock('expo-router/head', () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock('expo-linking', () => ({
  openURL: jest.fn().mockResolvedValue(true),
  canOpenURL: jest.fn().mockResolvedValue(true),
}));
// eslint-disable-next-line @typescript-eslint/no-require-imports
jest.mock('@/shared/storage', () => require('@/test-support/storageMock'));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { routerSpies } = require('@/test-support/expoRouterMock') as {
  routerSpies: { push: jest.Mock };
};
const mockOpenURL = Linking.openURL as jest.Mock;

const TOKEN = 'Zk3p9Q2v7XbYtR1sLm0aWg';

function shared(overrides: Partial<SharedItinerary> = {}): SharedItinerary {
  return {
    label: '포항 1박 2일',
    days: [
      {
        day: 1,
        slots: [
          {
            startAt: '10:00:00',
            endAt: '11:30:00',
            endsNextDay: false,
            distanceRange: null,
            nameKo: '호미곶',
            lat: 36.07,
            lng: 129.57,
            category: '관광지',
            openingHours: null,
            imageUrl: null,
            imageLicense: null,
            tags: ['바다'],
          },
          {
            startAt: '12:00:00',
            endAt: '13:00:00',
            endsNextDay: false,
            distanceRange: '약 3.2km · 도보 추정',
            nameKo: '죽도시장',
            lat: 36.03,
            lng: 129.37,
            category: '시장',
            openingHours: null,
            imageUrl: null,
            imageLicense: null,
            tags: [],
          },
        ],
      },
      { day: 2, slots: [] },
    ],
    stays: [],
    ...overrides,
  };
}

let requestedUrls: URL[];

function serveShared(body: SharedItinerary | 'notFound' | 'error'): void {
  server.use(
    http.get(`${BASE}/shared/:token`, ({ request }) => {
      requestedUrls.push(new URL(request.url));
      if (body === 'notFound') {
        return HttpResponse.json(
          { code: 'RESOURCE_NOT_FOUND' },
          { status: 404 }
        );
      }
      if (body === 'error') {
        return HttpResponse.json({ code: 'INTERNAL' }, { status: 500 });
      }
      return HttpResponse.json(body);
    })
  );
}

function renderPage(tracking = {}) {
  return render(<SharedItineraryPage token={TOKEN} tracking={tracking} />, {
    wrapper: createGcZeroWrapper(),
  });
}

beforeAll(() => {
  server.listen({ onUnhandledRequest: 'error' });
});
beforeEach(() => {
  requestedUrls = [];
  clearAccessToken();
  resetPressGuard();
  routerSpies.push.mockClear();
  mockOpenURL.mockClear();
});
afterEach(() => {
  server.resetHandlers();
  clearAccessToken();
});
afterAll(() => {
  server.close();
});

describe('SharedItineraryPage', () => {
  it('라벨·일차·슬롯을 그리고 달력 날짜·소요시간은 없다', async () => {
    serveShared(shared());
    renderPage();

    expect(
      await screen.findByTestId('shared-itinerary-label')
    ).toHaveTextContent('포항 1박 2일');
    expect(screen.getByText('1일차')).toBeTruthy();
    expect(screen.getByText('2일차')).toBeTruthy();
    expect(screen.getByText('10:00–11:30')).toBeTruthy();
    expect(screen.getByText('호미곶')).toBeTruthy();
    expect(screen.getByText('죽도시장')).toBeTruthy();
    expect(screen.getByText('약 3.2km · 도보 추정')).toBeTruthy();
    // 거리만 — 소요시간 표현(분·시간)과 달력 날짜가 화면 어디에도 없다.
    const texts = JSON.stringify(screen.toJSON());
    expect(texts).not.toMatch(/\d{4}-\d{2}-\d{2}/);
    expect(texts).not.toMatch(/소요/);
  });

  it('인기 숙소가 없으면 줄이 없다', async () => {
    serveShared(shared());
    renderPage();
    await screen.findByTestId('shared-itinerary-label');
    expect(screen.queryByTestId('shared-itinerary-stays')).toBeNull();
  });

  it('인기 숙소 카드 → 제휴 고지 → 아웃바운드에 src=share 가 실린다', async () => {
    serveShared(
      shared({
        stays: [
          {
            rank: 1,
            stayId: 'TRIPCOM:4645968',
            name: '호텔 베뉴지',
            address: null,
            imageUrl: 'https://example.com/a.jpg',
          },
        ],
      })
    );
    renderPage();

    fireEvent.press(await screen.findByTestId('curated-stay-card-4645968'));
    // 하트(저장)는 비로그인 공개 페이지에 없다.
    expect(screen.queryByTestId('curated-stay-heart-4645968')).toBeNull();
    fireEvent.press(await screen.findByTestId('stay-ota-confirm'));

    await waitFor(() => expect(mockOpenURL).toHaveBeenCalledTimes(1));
    const opened = new URL(mockOpenURL.mock.calls[0][0] as string);
    expect(opened.pathname).toBe('/api/v1/stays/TRIPCOM%3A4645968/outbound');
    expect(opened.searchParams.get('src')).toBe('share');
  });

  it('없는 링크는 404 안내이고 재시도 버튼이 없다', async () => {
    serveShared('notFound');
    renderPage();
    expect(
      await screen.findByText('링크가 없거나 공유가 중단됐어요')
    ).toBeTruthy();
    expect(screen.queryByTestId('shared-itinerary-retry')).toBeNull();
  });

  it('서버 오류는 재시도할 수 있는 얼굴이다', async () => {
    serveShared('error');
    renderPage();
    expect(await screen.findByText('일정을 불러오지 못했어요')).toBeTruthy();

    serveShared(shared());
    fireEvent.press(screen.getByTestId('shared-itinerary-retry'));
    expect(await screen.findByTestId('shared-itinerary-label')).toBeTruthy();
  });

  it('탭에 다시 들어와도 다시 부르지 않는다 — 서버가 열람 통계를 한 건씩 더하기 때문이다', async () => {
    serveShared(shared());
    renderPage();
    await screen.findByTestId('shared-itinerary-label');
    expect(requestedUrls).toHaveLength(1);

    act(() => focusManager.setFocused(false));
    act(() => focusManager.setFocused(true));
    await new Promise((r) => setTimeout(r, 50));

    expect(requestedUrls).toHaveLength(1);
  });

  it.each(['../me', '..%2Fme', 'short', `${TOKEN}x`, ''])(
    '모양이 틀린 토큰(%j)은 요청을 보내지 않고 404 안내를 그린다',
    async (bad) => {
      serveShared(shared());
      render(<SharedItineraryPage token={bad} tracking={{}} />, {
        wrapper: createGcZeroWrapper(),
      });

      expect(
        await screen.findByTestId('shared-itinerary-notfound')
      ).toBeTruthy();
      expect(requestedUrls).toHaveLength(0);
    }
  );

  it('src·utm 쿼리를 그대로 서버에 넘긴다', async () => {
    serveShared(shared());
    renderPage({
      src: 'kakao',
      utm_source: 'blog',
      utm_medium: 'post',
      utm_campaign: 'winter',
    });
    await screen.findByTestId('shared-itinerary-label');

    const q = requestedUrls[0].searchParams;
    expect(requestedUrls[0].pathname).toBe(`/api/v1/shared/${TOKEN}`);
    expect(q.get('src')).toBe('kakao');
    expect(q.get('utm_source')).toBe('blog');
    expect(q.get('utm_medium')).toBe('post');
    expect(q.get('utm_campaign')).toBe('winter');
  });

  it('비로그인은 내 걸로 복사 → 로그인(토큰은 싣지 않는다 — 읽는 쪽이 없어 주소창·기록에 노출만 는다)', async () => {
    serveShared(shared());
    renderPage();
    fireEvent.press(await screen.findByTestId('shared-itinerary-copy'));
    expect(routerSpies.push).toHaveBeenCalledWith('/(auth)/login');
    expect(JSON.stringify(routerSpies.push.mock.calls)).not.toContain(TOKEN);
  });

  it('로그인 상태에는 내 걸로 복사 버튼이 없다', async () => {
    setAccessToken('a');
    server.use(
      http.get(`${BASE}/me/settings`, () =>
        HttpResponse.json({ affiliateNoticeDismissed: false })
      )
    );
    serveShared(shared());
    renderPage();
    await screen.findByTestId('shared-itinerary-label');
    expect(screen.queryByTestId('shared-itinerary-copy')).toBeNull();
  });
});
