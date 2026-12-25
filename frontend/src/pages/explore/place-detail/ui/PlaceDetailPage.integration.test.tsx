import type { ReactNode } from 'react';
import { Share } from 'react-native';
import * as Linking from 'expo-linking';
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

import { BASE } from '@/test-support/apiBase';
import { server } from '@/mocks/server';
import { clearAccessToken, setAccessToken } from '@/shared/api/tokenManager';
import type { Place, SavedPlace } from '@/shared/api/index.schemas';

import { resetPressGuard } from '@/shared/lib/pressGuard';

import { PlaceDetailPage } from './PlaceDetailPage';
import { createGate } from '@/test-support/mswHookHarness';
import { createWrapper, newTestQueryClient } from '@/test-support/queryRender';
import { getGetSavedPlacesQueryKey } from '@/shared/api/index.hooks';
import { resetToast, WithToastHost } from '@/test-support/toastHarness';
import { copyText } from '@/shared/clipboard';
import { expectTypeOnePhotoDelivered } from '@/test-support/poiPhotoProbe';

/**
 * TRIP-1372(TRIP-824 단건 조회) · d06 장소 상세 배선(페이지 층).
 *
 * 상세는 `GET /places/{poiId}` 단건으로 그린다 — 목록·담은목록 캐시를 훑지 않는다. 그래서 딥링크·도우미
 * `next_action` 진입처럼 앞 화면 캐시가 하나도 없어도 그려진다. 이 스위트는 QueryClient 를 비워 둔 채 msw 로
 * 단건만 내려준다.
 *
 * ★ 회귀 심판: 목록 `GET /places` 는 **한 번도 안 불려야** 한다(`placesHandler`) — 옛 캐시-전용 구현으로 되돌아가거나
 *   목록 전량(약 2MB)을 받는 구현으로 가면 깨진다. 단건 요청은 `detailHits` 로 센다.
 *
 * 무엇을 보장하나:
 *  - **D1** 캐시가 비어 있어도 단건 응답으로 상세 표면을 그린다.
 *  - **D2·D3·D4** 하트가 `useSavedPlaces` 로 서버 토글된다(담김/미담김 글리프 testID, 색 아님).
 *  - **D5** 계약에 없는 필드(소개·입장료·관련사진)는 지어내지 않는다.
 *  - **D6** 뒤로가기가 딥링크에서 갇히지 않는다(canGoBack 폴백). **D7** 공유는 Share.share 를 이름으로.
 *  - **D8** 404(없음·UNVERIFIED)는 notFound 얼굴. **D9** 조회 중에는 loading(notFound 로 성급히 접지 않는다).
 *  - **D10** 404 가 아닌 실패는 notFound 가 아니라 오류 얼굴 + 다시 시도(INV-4).
 *  - **D11** 폐업(CLOSED)·유실(LOST)도 그려지되 상태 배지가 붙는다. ACTIVE 는 배지 없음.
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

jest.mock('expo-linking', () => ({ openURL: jest.fn() }));
const mockOpenURL = Linking.openURL as jest.Mock;

// TRIP-1799 — 클립보드 입구만 목한다(실제 클립보드는 jest 가 못 본다). 입구 자체는 shared/clipboard/index.test.ts 가 잰다.
jest.mock('@/shared/clipboard', () => ({ copyText: jest.fn() }));
const mockCopyText = copyText as jest.Mock;

const mockBack = jest.fn();
const mockReplace = jest.fn();
const mockCanGoBack = jest.fn();
jest.mock('expo-router', () => ({
  useRouter: () => ({
    back: mockBack,
    replace: mockReplace,
    canGoBack: mockCanGoBack,
    push: jest.fn(),
  }),
  useLocalSearchParams: () => ({}),
}));

function makePlace(overrides: Partial<Place> = {}): Place {
  return {
    poiId: 'p1',
    nameKo: '부산시립미술관',
    category: '문화',
    lat: 35.1,
    lng: 129.1,
    region: '부산 부산진구',
    openingHours: '10:00~18:00 (월 휴관)',
    imageUrl: null,
    imageLicense: null,
    tags: ['미술', '실내'],
    savedCount: 12,
    dataStatus: 'ACTIVE',
    ...overrides,
  };
}

type DetailReply = Place | 404 | 500;

// GET /places 회귀 심판 — 상세는 목록을 절대 부르면 안 된다(단건만).
let placesHandler: jest.Mock;
let detailHits: string[];
let detailReply: DetailReply;
let savedRows: SavedPlace[] = [];

beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
beforeEach(() => {
  savedRows = [];
  detailHits = [];
  detailReply = makePlace();
  mockBack.mockClear();
  mockOpenURL.mockReset();
  mockCopyText.mockReset();
  resetPressGuard();
  mockReplace.mockClear();
  mockCanGoBack.mockReset();
  mockCanGoBack.mockReturnValue(true);
  clearAccessToken();
  setAccessToken('valid-access');

  placesHandler = jest.fn(() =>
    HttpResponse.json({ items: [], nextCursor: null })
  );
  server.use(
    http.get(`${BASE}/places`, placesHandler),
    http.get(`${BASE}/places/:poiId`, ({ params }) => {
      detailHits.push(String(params.poiId));
      if (detailReply === 404 || detailReply === 500) {
        return new HttpResponse(null, { status: detailReply });
      }
      return HttpResponse.json(detailReply);
    }),
    http.get(`${BASE}/saved-places`, () => HttpResponse.json(savedRows)),
    http.post(`${BASE}/saved-places`, async ({ request }) => {
      const body = (await request.json()) as { poiId: string };
      const row: SavedPlace = {
        savedPlaceId: `saved-${body.poiId}`,
        savedAt: '2026-08-02T00:00:00Z',
        place: makePlace({ poiId: body.poiId }),
      };
      savedRows = [...savedRows, row];
      return HttpResponse.json(row, { status: 201 });
    }),
    http.delete(`${BASE}/saved-places/:savedPlaceId`, ({ params }) => {
      savedRows = savedRows.filter(
        (r) => r.savedPlaceId !== params.savedPlaceId
      );
      return new HttpResponse(null, { status: 204 });
    })
  );
});
afterEach(() => {
  server.resetHandlers();
  clearAccessToken();
});
// TRIP-1754 — 토스트 슬롯은 모듈 싱글턴이라 앞 테스트의 토스트가 샌다. 파일 최상위에서 비운다(describe 안이면 샌다).
afterEach(resetToast);
afterAll(() => server.close());

// 빈 QueryClient 로 그린다 — 앞 화면 캐시가 없는 딥링크 진입 그대로.
function renderDetail(poiId: string): void {
  const client = newTestQueryClient({ gcTime: 0 });
  function wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
  }
  render(<PlaceDetailPage poiId={poiId} />, { wrapper });
}

describe('D1 · d06 상세 표면 렌더 — 캐시 없이 단건으로', () => {
  // TRIP-1740 AC-7(T7) — 단건 응답의 imageLicense 가 d06 히어로 사진 칸까지 간다(Place 통째 전달 출구).
  it('TYPE1 서버 사진이면 히어로까지 유형이 닿아 cover 이고 출처 글자가 붙는다', async () => {
    detailReply = makePlace({
      imageUrl: 'https://img.example/hero.jpg',
      imageLicense: 'TYPE1',
    });
    renderDetail('p1');

    await waitFor(() =>
      expect(screen.getByTestId('explore-place-hero')).toBeOnTheScreen()
    );
    expectTypeOnePhotoDelivered(
      'explore-place-hero-photo',
      'https://img.example/hero.jpg'
    );
  });

  it('앞 화면 캐시가 비어 있어도 GET /places/{poiId} 로 그린다 — 목록은 부르지 않는다', async () => {
    renderDetail('p1');

    await waitFor(() =>
      expect(screen.getByTestId('explore-place-detail')).toBeOnTheScreen()
    );
    expect(detailHits).toEqual(['p1']);
    expect(placesHandler).not.toHaveBeenCalled();

    expect(screen.getByTestId('explore-place-hero')).toBeOnTheScreen();
    expect(screen.getByTestId('explore-place-back')).toBeOnTheScreen();
    expect(screen.getByTestId('explore-place-share')).toBeOnTheScreen();
    expect(screen.getByTestId('explore-place-save')).toBeOnTheScreen();
    expect(screen.getByTestId('explore-place-save-outline')).toBeOnTheScreen();
    expect(screen.getByTestId('explore-place-map')).toBeOnTheScreen();

    expect(screen.getByTestId('explore-place-title')).toHaveTextContent(
      '부산시립미술관'
    );
    expect(screen.getByTestId('explore-place-openhours')).toHaveTextContent(
      '10:00~18:00 (월 휴관)'
    );
    expect(screen.getByTestId('explore-place-address')).toHaveTextContent(
      '부산 부산진구'
    );
    expect(screen.getByText('#미술')).toBeOnTheScreen();
    expect(screen.getByText('#실내')).toBeOnTheScreen();
  });
});

describe('D2·D3·D4 · 저장 하트 서버 토글', () => {
  it('D2 미담김 하트를 누르면 save(place) 가 나가고 filled+selected 로 굳는다', async () => {
    renderDetail('p1');
    await waitFor(() =>
      expect(screen.getByTestId('explore-place-save-outline')).toBeOnTheScreen()
    );

    fireEvent.press(screen.getByTestId('explore-place-save'));

    await waitFor(() =>
      expect(screen.getByTestId('explore-place-save-filled')).toBeOnTheScreen()
    );
    expect(screen.queryByTestId('explore-place-save-outline')).toBeNull();
    expect(screen.getByTestId('explore-place-save')).toBeSelected();
  });

  it('D3 재진입 시 savedPoiIds 에 있으면 처음부터 filled 다', async () => {
    savedRows = [
      {
        savedPlaceId: 'saved-p1',
        savedAt: '2026-08-01T00:00:00Z',
        place: makePlace(),
      },
    ];
    renderDetail('p1');

    await waitFor(() =>
      expect(screen.getByTestId('explore-place-save-filled')).toBeOnTheScreen()
    );
    expect(screen.queryByTestId('explore-place-save-outline')).toBeNull();
    expect(screen.getByTestId('explore-place-save')).toBeSelected();
  });

  it('D4 저장 실패 시 하트가 안 굳고(롤백) 안내가 뜬다 (INV-4)', async () => {
    server.use(
      http.post(
        `${BASE}/saved-places`,
        () => new HttpResponse(null, { status: 500 })
      )
    );
    renderDetail('p1');
    await waitFor(() =>
      expect(screen.getByTestId('explore-place-save-outline')).toBeOnTheScreen()
    );

    fireEvent.press(screen.getByTestId('explore-place-save'));

    await waitFor(() =>
      expect(screen.getByTestId('explore-place-saveerror')).toBeOnTheScreen()
    );
    expect(screen.getByTestId('explore-place-save-outline')).toBeOnTheScreen();
    expect(screen.queryByTestId('explore-place-save-filled')).toBeNull();
    expect(screen.getByTestId('explore-place-save')).not.toBeSelected();
  });
});

describe('D5 · 무발명 (INV-1)', () => {
  it('계약에 없는 필드는 지어내지 않는다 — 주소=미확인, 없는 블록의 testID 부재', async () => {
    detailReply = makePlace({ region: null, openingHours: null, tags: [] });
    renderDetail('p1');
    await waitFor(() =>
      expect(screen.getByTestId('explore-place-detail')).toBeOnTheScreen()
    );

    expect(screen.getByTestId('explore-place-address')).toHaveTextContent(
      '미확인'
    );
    expect(
      screen.getByTestId('explore-place-unknown-openhours')
    ).toBeOnTheScreen();
    expect(screen.queryByTestId('explore-place-openhours')).toBeNull();

    // imageUrls·admissionFee·description 은 서버에 아직 없다(TRIP-824 잔여) — 그리지 않는다.
    expect(screen.queryByTestId('explore-place-intro')).toBeNull();
    expect(screen.queryByTestId('explore-place-fee')).toBeNull();
    expect(screen.queryByTestId('explore-place-relphotos')).toBeNull();
    expect(screen.queryByTestId('explore-place-galcount')).toBeNull();
  });
});

describe('D6 · 뒤로가기 딥링크 탈출', () => {
  it('히스토리가 있으면 back(), 딥링크면 홈으로 replace 한다', async () => {
    renderDetail('p1');
    await waitFor(() =>
      expect(screen.getByTestId('explore-place-back')).toBeOnTheScreen()
    );
    fireEvent.press(screen.getByTestId('explore-place-back'));
    expect(mockBack).toHaveBeenCalledTimes(1);
    expect(mockReplace).not.toHaveBeenCalled();

    mockBack.mockClear();
    mockCanGoBack.mockReturnValue(false);
    renderDetail('p1');
    const backs = await screen.findAllByTestId('explore-place-back');
    fireEvent.press(backs[backs.length - 1]);
    // TRIP-1685 — 폴백이 홈(/(tabs))에서 탐색 탭으로 바뀌었다(장소 상세의 입구는 탐색).
    expect(mockReplace).toHaveBeenCalledWith('/explore');
    expect(mockBack).not.toHaveBeenCalled();
  });
});

describe('D7 · 공유 실동작', () => {
  it('공유를 누르면 Share.share 가 place.nameKo 로 불린다', async () => {
    const spy = jest
      .spyOn(Share, 'share')
      .mockResolvedValue({ action: 'sharedAction' } as never);

    renderDetail('p1');
    await waitFor(() =>
      expect(screen.getByTestId('explore-place-share')).toBeOnTheScreen()
    );

    fireEvent.press(screen.getByTestId('explore-place-share'));

    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][0].message).toBe('부산시립미술관');
    spy.mockRestore();
  });
});

describe('D12 · 네이버 지도에서 보기', () => {
  const APP_URL = `nmap://place?lat=35.1&lng=129.1&name=${encodeURIComponent('부산시립미술관')}&appname=com.trippilot.travel`;
  const WEB_URL = `https://map.naver.com/p/search/${encodeURIComponent('부산시립미술관')}`;

  async function renderAndPress(): Promise<void> {
    renderDetail('p1');
    await waitFor(() =>
      expect(screen.getByTestId('explore-place-open-naver')).toBeOnTheScreen()
    );
    fireEvent.press(screen.getByTestId('explore-place-open-naver'));
  }

  it('누르면 앱 URL 을 연다 — 같은 틱 두 번 눌러도 한 번이다', async () => {
    mockOpenURL.mockResolvedValue(undefined);
    renderDetail('p1');
    await waitFor(() =>
      expect(screen.getByTestId('explore-place-open-naver')).toBeOnTheScreen()
    );
    fireEvent.press(screen.getByTestId('explore-place-open-naver'));
    fireEvent.press(screen.getByTestId('explore-place-open-naver'));

    await waitFor(() => expect(mockOpenURL).toHaveBeenCalledTimes(1));
    expect(mockOpenURL).toHaveBeenCalledWith(APP_URL);
    expect(screen.queryByTestId('explore-place-opennaver-error')).toBeNull();
  });

  it('한 번 실패해 배너가 뜬 뒤 다시 눌러 성공하면 배너가 사라진다', async () => {
    mockOpenURL.mockRejectedValueOnce(new Error('x'));
    mockOpenURL.mockRejectedValueOnce(new Error('x'));
    mockOpenURL.mockResolvedValue(undefined);
    await renderAndPress();
    expect(
      await screen.findByTestId('explore-place-opennaver-error')
    ).toBeOnTheScreen();

    resetPressGuard();
    fireEvent.press(screen.getByTestId('explore-place-open-naver'));
    await waitFor(() =>
      expect(
        screen.queryByTestId('explore-place-opennaver-error')
      ).not.toBeOnTheScreen()
    );
  });

  it('앱이 없어 reject 되면 웹 URL 로 강등한다', async () => {
    mockOpenURL.mockRejectedValueOnce(new Error('no app'));
    mockOpenURL.mockResolvedValueOnce(undefined);
    await renderAndPress();

    await waitFor(() => expect(mockOpenURL).toHaveBeenCalledTimes(2));
    expect(mockOpenURL).toHaveBeenLastCalledWith(WEB_URL);
    expect(screen.queryByTestId('explore-place-opennaver-error')).toBeNull();
  });

  it('앱·웹 모두 실패하면 안내 배너를 띄운다(INV-4)', async () => {
    mockOpenURL.mockRejectedValue(new Error('x'));
    await renderAndPress();

    expect(
      await screen.findByTestId('explore-place-opennaver-error')
    ).toBeOnTheScreen();
  });
});

describe('D8·D9·D10 · 얼굴 판정', () => {
  it('D8 단건이 404(없음·UNVERIFIED)면 notFound 얼굴이다', async () => {
    detailReply = 404;
    renderDetail('ghost');

    await waitFor(() =>
      expect(screen.getByTestId('explore-place-notfound')).toBeOnTheScreen()
    );
    expect(detailHits).toEqual(['ghost']);
    expect(screen.queryByTestId('explore-place-detail')).toBeNull();
    expect(screen.queryByTestId('explore-place-error')).toBeNull();
    expect(placesHandler).not.toHaveBeenCalled();
  });

  it('D9 응답 전에는 loading 만 그린다(notFound·상세로 성급히 접지 않는다)', async () => {
    renderDetail('p1');

    expect(screen.getByTestId('explore-place-loading')).toBeOnTheScreen();
    expect(screen.queryByTestId('explore-place-notfound')).toBeNull();
    expect(screen.queryByTestId('explore-place-detail')).toBeNull();

    await waitFor(() =>
      expect(screen.getByTestId('explore-place-detail')).toBeOnTheScreen()
    );
    expect(screen.queryByTestId('explore-place-loading')).toBeNull();
  });

  it('D10 404 가 아닌 실패는 notFound 가 아니라 오류 얼굴이고, 다시 시도하면 다시 묻는다 (INV-4)', async () => {
    detailReply = 500;
    renderDetail('p1');

    await waitFor(() =>
      expect(screen.getByTestId('explore-place-error')).toBeOnTheScreen()
    );
    expect(screen.queryByTestId('explore-place-notfound')).toBeNull();
    expect(detailHits).toHaveLength(1);

    detailReply = makePlace();
    fireEvent.press(screen.getByTestId('explore-place-retry'));

    await waitFor(() =>
      expect(screen.getByTestId('explore-place-detail')).toBeOnTheScreen()
    );
    expect(detailHits).toHaveLength(2);
  });

  it('D10 오류 얼굴에도 뒤로가 있다(딥링크에서 갇히지 않는다)', async () => {
    detailReply = 500;
    mockCanGoBack.mockReturnValue(false);
    renderDetail('p1');
    await waitFor(() =>
      expect(screen.getByTestId('explore-place-error')).toBeOnTheScreen()
    );

    fireEvent.press(screen.getByTestId('explore-place-error-back'));

    expect(mockReplace.mock.calls).toEqual([['/explore']]);
    expect(mockBack).not.toHaveBeenCalled();
  });
});

describe('D11 · 폐업·유실 장소도 그리되 상태를 알린다', () => {
  it.each([
    ['CLOSED', '폐업'],
    ['LOST', '미확인'],
  ] as const)('%s → "%s" 배지', async (dataStatus, label) => {
    detailReply = makePlace({ dataStatus });
    renderDetail('p1');

    await waitFor(() =>
      expect(screen.getByTestId('explore-place-detail')).toBeOnTheScreen()
    );
    expect(screen.getByTestId('explore-place-status-badge')).toHaveTextContent(
      label
    );
  });

  it('ACTIVE 는 배지가 없다', async () => {
    renderDetail('p1');
    await waitFor(() =>
      expect(screen.getByTestId('explore-place-detail')).toBeOnTheScreen()
    );
    expect(screen.queryByTestId('explore-place-status-badge')).toBeNull();
  });
});

// ── TRIP-1015 D · d06 장소 없음 얼굴에도 뒤로가 있다 (QA #096 · US-SHELL-04 예외 · 결정 3) ──
// 상세 얼굴의 뒤로(`explore-place-back`)와 같은 폴백 규칙(canGoBack → back, 아니면 홈 replace)을 쓰되,
// testID 는 따로 둔다. 안내(StateNotice)엔 행동 버튼을 두지 않는다(결정 3).
describe('🔴 1015-D · d06 장소 없음 얼굴의 뒤로 (explore-place-notfound-back)', () => {
  async function renderNotFound(): Promise<void> {
    detailReply = 404;
    renderDetail('ghost');
    await waitFor(() =>
      expect(screen.getByTestId('explore-place-notfound')).toBeOnTheScreen()
    );
  }

  it('D1 뒤로 버튼이 있고(역할 button · 이름 "뒤로"), 안내 밖에 있으며, 안내엔 행동 버튼이 없다', async () => {
    await renderNotFound();

    // 역할 button · 접근성 이름 "뒤로"인 요소가 정확히 그 testID 다(스크린리더로도 찾을 수 있다).
    const back = screen.getByRole('button', { name: '뒤로' });
    expect(back).toHaveProp('testID', 'explore-place-notfound-back');
    const notFound = screen.getByTestId('explore-place-notfound');
    expect(
      within(notFound).queryByTestId('explore-place-notfound-back')
    ).toBeNull();
    expect(within(notFound).queryAllByRole('button')).toHaveLength(0);
  });

  it('D2 히스토리가 있으면 back 1회 · replace 0회', async () => {
    await renderNotFound();

    fireEvent.press(screen.getByTestId('explore-place-notfound-back'));

    expect(mockBack).toHaveBeenCalledTimes(1);
    expect(mockReplace).not.toHaveBeenCalled();
  });

  it('D3 딥링크(히스토리 없음)면 홈으로 replace 1회 · back 0회', async () => {
    mockCanGoBack.mockReturnValue(false);
    await renderNotFound();

    fireEvent.press(screen.getByTestId('explore-place-notfound-back'));

    expect(mockReplace.mock.calls).toEqual([['/explore']]);
    expect(mockBack).not.toHaveBeenCalled();
  });
});

// B안(2026-11-01) — 뷰 단위 `PlaceDetailScreen.test.tsx` 를 지우며 통합이 못 잡던 결함을 옮겼다.
describe('화면 동작 — 부제 · 영업시간 줄바꿈 · 원 버튼 이름', () => {
  it('부제는 [카테고리 · 지역] 을 잇는다', async () => {
    renderDetail('p1');

    expect(await screen.findByText('문화 · 부산 부산진구')).toBeOnTheScreen();
  });

  // TRIP-988 A — 원문 `<br>` 은 줄바꿈으로. 기본 정규화는 줄바꿈을 공백으로 접어 항등 normalizer 로 잰다.
  it('영업시간 원문 `<br>` 은 태그 자리에서 두 줄로 나뉜다', async () => {
    detailReply = makePlace({
      openingHours: '월요일~토요일 12:00~22:30<br>- 일요일 12:00~21:30',
    });
    renderDetail('p1');

    const hours = await screen.findByTestId('explore-place-openhours');
    expect(hours).toHaveTextContent(
      '월요일~토요일 12:00~22:30\n- 일요일 12:00~21:30',
      { normalizer: (text: string) => text }
    );
  });

  // TRIP-1302 · TRIP-1281 — 라벨이 없으면 iOS 가 testID 를 읽는다. 하트 이름은 담김과 무관하다.
  it('뒤로·공유·하트가 사람 말 이름으로 읽히고, 하트 이름은 담은 뒤에도 같다', async () => {
    renderDetail('p1');
    await screen.findByTestId('explore-place-detail');

    expect(screen.getByRole('button', { name: '뒤로' })).toHaveProp(
      'testID',
      'explore-place-back'
    );
    expect(screen.getByRole('button', { name: '공유' })).toHaveProp(
      'testID',
      'explore-place-share'
    );
    fireEvent.press(
      screen.getByRole('button', { name: '부산시립미술관 저장' })
    );

    await waitFor(() =>
      expect(screen.getByTestId('explore-place-save')).toBeSelected()
    );
    expect(screen.getByTestId('explore-place-save')).toHaveAccessibleName(
      '부산시립미술관 저장'
    );
  });
});

/**
 * TRIP-1754 · 담은 장소 조회가 **실패했는데 하트가 "안 담김"으로 보이는** 문제(INV-4) — 실제 500 응답으로 잰다.
 *
 *  - **PD1** 장소 200 + `GET /saved-places` 500 → 토스트(문구·오류 아이콘) · 하트가 눌린다(비활성 아님).
 *  - **PD2** 장소 404(없음 얼굴 — 하트가 안 그려진다) + 담은 목록 500 → 토스트 없음(없는 하트 위에 소음을 얹지 않는다).
 *  - **PD3** 둘 다 성공이면 토스트 없음.
 */
describe('TRIP-1754 · 담은 장소 조회 실패 — 토스트 · 하트', () => {
  const TOAST = 'saved-list-load-error';
  const TOAST_TEXT = '저장 목록을 불러오지 못했어요';

  function renderDetailWithToast(poiId: string): void {
    const client = newTestQueryClient({ gcTime: 0 });
    function wrapper({ children }: { children: ReactNode }) {
      return (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      );
    }
    render(
      <WithToastHost>
        <PlaceDetailPage poiId={poiId} />
      </WithToastHost>,
      { wrapper }
    );
  }
  function failSavedList(): void {
    server.use(
      http.get(`${BASE}/saved-places`, () =>
        HttpResponse.json(
          { error: { code: 'INTERNAL', message: '서버 오류' } },
          { status: 500 }
        )
      )
    );
  }

  it('PD1 장소 200 + 담은 목록 500 → 토스트 · 하트는 눌린다(비활성 아님)', async () => {
    // 준비
    failSavedList();

    // 실행
    renderDetailWithToast('p1');
    const toast = await screen.findByTestId(TOAST);

    // 단언
    expect(within(toast).getByText(TOAST_TEXT)).toBeOnTheScreen();
    expect(screen.getByTestId(`${TOAST}-error-icon`)).toBeOnTheScreen();
    expect(screen.getByTestId('explore-place-save')).not.toBeDisabled();
  });

  it('PD2 장소 404(없음 얼굴) + 담은 목록 500 → 하트가 없는 얼굴이라 토스트가 없다', async () => {
    // 준비
    detailReply = 404;
    failSavedList();

    // 실행
    renderDetailWithToast('p1');
    await screen.findByTestId('explore-place-notfound');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
    });

    // 단언 — 긍정 앵커(없음 얼굴·하트 없음)와 함께 토스트 없음.
    expect(screen.queryByTestId('explore-place-save')).toBeNull();
    expect(screen.queryByTestId(TOAST)).toBeNull();
  });

  it('PD3 장소·담은 목록 모두 성공이면 토스트가 없다', async () => {
    // 실행
    renderDetailWithToast('p1');
    await waitFor(() =>
      expect(screen.getByTestId('explore-place-save-outline')).toBeOnTheScreen()
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
    });

    // 단언 — (앞 테스트의 토스트가 샌 거라면 여기서 red 로 드러난다: 파일 최상위 afterEach 가 비운다.)
    expect(screen.queryByTestId(TOAST)).toBeNull();
  });

  // 5-b 후 심판 보강(03b W1·W2) — PD1~PD3 는 "새 마운트 + 첫 응답이 곧바로 500"이라 훅의 두 표식(`loadFailed` 모름 ·
  // `loadFailureConfirmed` 확정)이 같은 값이다. 둘이 갈리는 구간(실패 캐시 위 재마운트의 응답 대기)과 effect 의존 배열(1회)은 아래가 문다.
  it('PD4 실패 캐시 위에 다시 열면 — 재조회 중엔 토스트 없음 · 실패로 굳으면 1회 · 그 뒤 재조회엔 다시 안 뜬다', async () => {
    // 준비 — 담은 장소 응답 큐: ① 500 ② 문 뒤에서 500 ③ 500. 캐시가 남는 클라이언트로 두 번 그린다.
    const gate = createGate();
    const replies: ('500' | 'hold500')[] = ['500', 'hold500', '500'];
    let savedGets = 0;
    server.use(
      http.get(`${BASE}/saved-places`, async () => {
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
          <PlaceDetailPage poiId="p1" />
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
      await screen.findByTestId('explore-place-save');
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
          queryKey: getGetSavedPlacesQueryKey(),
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

/**
 * TRIP-1799 · d06 주소 행 — 전체 주소를 보이고(address → region → 미확인), 진짜 주소가 있을 때만 복사 버튼.
 *
 *  - **AD1** 도로명 주소가 있으면 지역명이 아니라 주소를 보이고 복사 버튼이 있다.
 *  - **AD2~AD4** 지역명 폴백·공백 주소·둘 다 없음은 글자만 — 복사 버튼 없음(지역명을 「주소 복사」로 넣어 봐야 쓸모가 없다).
 *  - **AD5** 누르면 화면에 보이는(trim 한) 주소로 복사 입구가 1회 불리고 「주소를 복사했어요」.
 *  - **AD6·AD7** 복사가 실패하면(false · reject) 「복사했어요」 대신 에러 토스트(INV-4).
 *  - **AD8** 아이콘뿐인 버튼이라 접근성 이름 「주소 복사」.
 *
 * (개념) 클립보드 = 기기가 임시로 들고 있는 복사 내용. 입구 `copyText` 는 성공이면 true 를 돌려준다.
 * 3동작: 준비(주소 데이터 · 입구 응답) → 실행(복사 버튼 누름) → 단언(입구 인자 · 토스트).
 */
describe('장소 상세 주소 — 보이기 · 복사', () => {
  const ADDRESS = '부산광역시 해운대구 APEC로 58';
  const COPY = 'explore-place-address-copy';
  const COPIED = 'explore-place-address-copied';
  const FAILED = 'explore-place-address-copy-failed';

  function renderWithToast(): void {
    const client = newTestQueryClient({ gcTime: 0 });
    function wrapper({ children }: { children: ReactNode }) {
      return (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      );
    }
    render(
      <WithToastHost>
        <PlaceDetailPage poiId="p1" />
      </WithToastHost>,
      { wrapper }
    );
  }
  async function renderLoaded(): Promise<void> {
    renderWithToast();
    await screen.findByTestId('explore-place-detail');
  }

  it('AD1 주소가 있으면 지역명이 아니라 주소를 보이고 복사 버튼이 있다', async () => {
    detailReply = makePlace({ address: ADDRESS, region: '부산 해운대구' });

    await renderLoaded();

    expect(screen.getByTestId('explore-place-address')).toHaveTextContent(
      ADDRESS
    );
    expect(screen.getByTestId(COPY)).toBeOnTheScreen();
  });

  it('AD2 주소가 null 이면 지역명을 보이고 복사 버튼은 없다', async () => {
    detailReply = makePlace({ address: null, region: '부산 부산진구' });

    await renderLoaded();

    expect(screen.getByTestId('explore-place-address')).toHaveTextContent(
      '부산 부산진구'
    );
    expect(screen.queryByTestId(COPY)).toBeNull();
  });

  it.each([[''], ['   ']])(
    'AD3 주소가 %j 이면 null 과 같이 지역명으로 접고 복사 버튼은 없다',
    async (blank) => {
      detailReply = makePlace({ address: blank, region: '부산 부산진구' });

      await renderLoaded();

      expect(screen.getByTestId('explore-place-address')).toHaveTextContent(
        '부산 부산진구'
      );
      expect(screen.queryByTestId(COPY)).toBeNull();
    }
  );

  it('AD4 주소도 지역명도 없으면 미확인이고 복사 버튼은 없다', async () => {
    detailReply = makePlace({ address: null, region: null });

    await renderLoaded();

    expect(screen.getByTestId('explore-place-address')).toHaveTextContent(
      '미확인'
    );
    expect(screen.queryByTestId(COPY)).toBeNull();
  });

  it('AD5 누르면 보이는(trim 한) 주소로 복사 입구가 1회 불리고 「주소를 복사했어요」가 뜬다', async () => {
    // 준비 — 앞뒤 공백이 섞인 주소(표시 단언은 공백을 접어 trim 유무를 못 가른다 — 입구 인자로 잰다)
    mockCopyText.mockResolvedValue(true);
    detailReply = makePlace({
      address: `  ${ADDRESS} `,
      region: '부산 해운대구',
    });
    await renderLoaded();
    expect(screen.queryByTestId(COPIED)).toBeNull();
    expect(screen.queryByTestId(FAILED)).toBeNull();

    // 실행
    fireEvent.press(screen.getByTestId(COPY));

    // 단언
    const toast = await screen.findByTestId(COPIED);
    expect(within(toast).getByText('주소를 복사했어요')).toBeOnTheScreen();
    expect(screen.getByTestId(`${COPIED}-success-icon`)).toBeOnTheScreen();
    expect(screen.queryByTestId(FAILED)).toBeNull();
    expect(mockCopyText).toHaveBeenCalledTimes(1);
    expect(mockCopyText.mock.calls[0][0]).toBe(ADDRESS);
  });

  it('AD6 복사가 실패(false)하면 「복사했어요」 없이 에러 토스트가 뜬다 (INV-4)', async () => {
    mockCopyText.mockResolvedValue(false);
    detailReply = makePlace({ address: ADDRESS });
    await renderLoaded();
    expect(screen.queryByTestId(COPIED)).toBeNull();
    expect(screen.queryByTestId(FAILED)).toBeNull();

    fireEvent.press(screen.getByTestId(COPY));

    const toast = await screen.findByTestId(FAILED);
    expect(
      within(toast).getByText('주소를 복사하지 못했어요')
    ).toBeOnTheScreen();
    expect(screen.getByTestId(`${FAILED}-error-icon`)).toBeOnTheScreen();
    expect(screen.queryByTestId(COPIED)).toBeNull();
  });

  it('AD7 입구가 reject 해도 화면은 살아 있고 에러 토스트가 뜬다', async () => {
    mockCopyText.mockRejectedValue(new Error('boom'));
    detailReply = makePlace({ address: ADDRESS });
    await renderLoaded();

    fireEvent.press(screen.getByTestId(COPY));

    expect(await screen.findByTestId(FAILED)).toBeOnTheScreen();
    expect(screen.queryByTestId(COPIED)).toBeNull();
    expect(screen.getByTestId('explore-place-detail')).toBeOnTheScreen();
  });

  it('AD8 복사 버튼은 「주소 복사」 이름의 버튼이다', async () => {
    detailReply = makePlace({ address: ADDRESS });

    await renderLoaded();

    expect(screen.getByRole('button', { name: '주소 복사' })).toHaveProp(
      'testID',
      COPY
    );
  });
});
