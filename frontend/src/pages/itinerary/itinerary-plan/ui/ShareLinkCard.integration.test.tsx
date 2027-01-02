import { Share } from 'react-native';
import { http, HttpResponse } from 'msw';
import {
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react-native';

import { server } from '@/mocks/server';
import { BASE } from '@/test-support/apiBase';
import { createGcZeroWrapper } from '@/test-support/queryRender';

import { copyText } from '@/shared/clipboard';
import { showToast } from '@/shared/ui/Toast';

import { ShareLinkCard } from './ShareLinkCard';

/**
 * 일정 공유 켜기/끄기 카드 — 켜짐 여부는 서버가 알려 주고, 링크는 만든 응답에서만 보인다.
 *
 *  - 꺼짐 → '링크 만들기' → POST → 링크가 공유 창(Share.share)으로 나가고 글자로도 보인다.
 *  - 켜짐 → '링크 다시 만들기'(POST)·'공유 끄기'(DELETE) — 끄면 다시 꺼짐 얼굴.
 *  - 켜짐 여부를 모르는 동안(조회 중·실패)은 카드가 없다 — 꺼진 것으로 짐작해 켜진 링크를 갈아 끼우지 않게.
 */

jest.mock('@/shared/ui/Toast', () => ({ showToast: jest.fn() }));
jest.mock('@/shared/clipboard', () => ({ copyText: jest.fn() }));

const TRIP = 'trip-1';
const URL_RE = /^https:\/\/app\.trippilot\.co\.kr\/s\/Zk3p9Q2v7XbYtR1sLm0aWg$/;

let enabled: boolean;
let calls: string[];

beforeAll(() => {
  server.listen({ onUnhandledRequest: 'error' });
});
beforeEach(() => {
  enabled = false;
  calls = [];
  jest.spyOn(Share, 'share').mockResolvedValue({ action: 'sharedAction' });
  (copyText as jest.Mock).mockReset().mockResolvedValue(true);
  (showToast as jest.Mock).mockClear();
  server.use(
    http.get(`${BASE}/trips/${TRIP}/share`, () =>
      HttpResponse.json({
        enabled,
        createdAt: enabled ? '2026-12-31T00:00:00Z' : null,
      })
    ),
    http.post(`${BASE}/trips/${TRIP}/share`, () => {
      calls.push('POST');
      enabled = true;
      return HttpResponse.json(
        { token: 'Zk3p9Q2v7XbYtR1sLm0aWg', createdAt: '2026-12-31T00:00:00Z' },
        { status: 201 }
      );
    }),
    http.delete(`${BASE}/trips/${TRIP}/share`, () => {
      calls.push('DELETE');
      enabled = false;
      return new HttpResponse(null, { status: 204 });
    })
  );
});
afterEach(() => {
  server.resetHandlers();
  jest.restoreAllMocks();
});
afterAll(() => {
  server.close();
});

function renderCard() {
  return render(<ShareLinkCard tripId={TRIP} />, {
    wrapper: createGcZeroWrapper(),
  });
}

describe('ShareLinkCard', () => {
  it('꺼짐 → 링크 만들기 → 공유 창에 링크가 나가고 글자로도 보인다', async () => {
    renderCard();
    fireEvent.press(await screen.findByTestId('itinerary-share-create'));

    await waitFor(() => expect(Share.share).toHaveBeenCalledTimes(1));
    expect((Share.share as jest.Mock).mock.calls[0][0].message).toMatch(URL_RE);
    expect(screen.getByTestId('itinerary-share-url')).toHaveTextContent(URL_RE);
    // 만든 뒤에는 켜짐 얼굴로 바뀐다(서버 상태 재조회).
    expect(await screen.findByTestId('itinerary-share-remove')).toBeTruthy();
    expect(calls).toEqual(['POST']);
  });

  it('켜짐 → 공유 끄기 → 꺼짐 얼굴', async () => {
    enabled = true;
    renderCard();
    fireEvent.press(await screen.findByTestId('itinerary-share-remove'));

    await waitFor(() => expect(calls).toEqual(['DELETE']));
    expect(await screen.findByText('링크로 일정 공유')).toBeTruthy();
    expect(screen.queryByTestId('itinerary-share-remove')).toBeNull();
  });

  it('켜짐 → 링크 다시 만들기는 POST 한 번', async () => {
    enabled = true;
    renderCard();
    expect(await screen.findByText('링크로 공유 중이에요')).toBeTruthy();
    fireEvent.press(screen.getByTestId('itinerary-share-create'));
    await waitFor(() => expect(calls).toEqual(['POST']));
  });

  it('켜짐 여부를 모르면(조회 실패) 카드를 그리지 않는다', async () => {
    server.use(
      http.get(`${BASE}/trips/${TRIP}/share`, () =>
        HttpResponse.json({ code: 'INTERNAL' }, { status: 500 })
      )
    );
    renderCard();
    await waitFor(() =>
      expect(screen.getByTestId('itinerary-share-hidden')).toBeTruthy()
    );
    expect(screen.queryByTestId('itinerary-share-create')).toBeNull();
  });

  it('만든 직후 링크 복사 버튼이 링크를 클립보드로 복사하고 성공 토스트를 띄운다', async () => {
    renderCard();
    fireEvent.press(await screen.findByTestId('itinerary-share-create'));
    fireEvent.press(await screen.findByTestId('itinerary-share-copy'));

    await waitFor(() => expect(copyText).toHaveBeenCalledTimes(1));
    expect((copyText as jest.Mock).mock.calls[0][0]).toMatch(URL_RE);
    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(
        expect.objectContaining({ testID: 'itinerary-share-copied' })
      )
    );
  });

  it('복사가 안 되면 성공이라고 말하지 않고, 링크 글자는 그대로 남는다(INV-4)', async () => {
    (copyText as jest.Mock).mockResolvedValue(false);
    renderCard();
    fireEvent.press(await screen.findByTestId('itinerary-share-create'));
    fireEvent.press(await screen.findByTestId('itinerary-share-copy'));

    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(
        expect.objectContaining({ testID: 'itinerary-share-copy-failed' })
      )
    );
    expect(showToast).not.toHaveBeenCalledWith(
      expect.objectContaining({ testID: 'itinerary-share-copied' })
    );
    expect(screen.getByTestId('itinerary-share-url')).toHaveTextContent(URL_RE);
  });

  it('링크를 갖고 있지 않으면(이미 켜진 채 다시 들어옴) 복사 버튼이 없다 — 서버도 원문을 모른다', async () => {
    enabled = true;
    renderCard();
    expect(await screen.findByText('링크로 공유 중이에요')).toBeTruthy();
    expect(screen.queryByTestId('itinerary-share-copy')).toBeNull();
  });
});
