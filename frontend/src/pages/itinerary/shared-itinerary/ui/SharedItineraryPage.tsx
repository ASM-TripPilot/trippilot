import type { ReactElement } from 'react';
import { Platform, ScrollView, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useRouter } from 'expo-router';
import Head from 'expo-router/head';

import { curatedKey, CuratedStayRow } from '@/features/curated-stay';
import { OtaChoiceSheet, useStayOutboundFlow } from '@/features/stay-outbound';
import { isNotFound, useAccessToken } from '@/shared/api';
import { useGetSharedToken } from '@/shared/api/index.hooks';
import type {
  GetSharedTokenParams,
  SharedSlot,
} from '@/shared/api/index.schemas';
import { guardPress } from '@/shared/lib/pressGuard';
import { Button } from '@/shared/ui/Button';
import { PoiPhoto } from '@/shared/ui/PoiPhoto';

/**
 * 공유 일정 열람 배선(비로그인·읽기 전용). `GET /shared/{token}` 한 번이 일정·인기 숙소를 다 준다.
 *
 * - 서버가 이미 개인 정보를 걸러 준 모양이다 — 작성자·여행 제목·달력 날짜·숙소·방문 기록이 없다. 그래서 이 화면은 `Day N` 만 말하고
 *   시각 범위는 서버 검증값 그대로(INV-2), 이동은 거리 문자열만 그린다(INV-3 — 소요시간 없음).
 * - 없는 링크·끈 링크·삭제된 여행은 서버가 같은 404 로 답한다 — 이유를 구분해 말하지 않는다.
 * - 숙소 카드는 하트 없이 아웃바운드만(`src=share`). 제휴 고지 시트는 게스트 규칙 그대로(체크박스 숨김).
 * - **noindex**: 웹에서만 `<meta robots>` 를 단다(SPA 라 크롤러가 JS 를 안 돌리면 이 태그는 안 보인다 — 진짜 막는 건 서버의
 *   `X-Robots-Tag`). 네이티브엔 Head 가 의미 없다(Apple 핸드오프로 색인되지 않게 아예 안 그린다).
 */
/** 서버가 내는 공유 토큰 모양(22자 base64url) — 백엔드 `ShareLinkService.TOKEN` 과 같다. */
const SHARE_TOKEN = /^[A-Za-z0-9_-]{22}$/;

export function SharedItineraryPage({
  token,
  tracking,
}: {
  token: string;
  tracking: GetSharedTokenParams;
}): ReactElement {
  const router = useRouter();
  const isGuest = useAccessToken() === null;
  // 자동 재시도 끔 — 404 도 기본 재시도 지연 뒤에야 안내가 뜬다. 재시도는 버튼이 맡는다.
  // 서버는 열람(GET)마다 통계 한 건을 더한다 — 탭에 다시 들어오거나 네트워크가 돌아올 때 자동으로 다시 부르면 열람 수가 부풀려진다.
  // 재시도는 버튼이 맡는다. 토큰 모양이 틀리면 요청 자체를 보내지 않는다(`..%2Fme` 가 디코딩돼 다른 경로로 새는 것을 막는다).
  const validToken = SHARE_TOKEN.test(token);
  const query = useGetSharedToken(token, tracking, {
    query: {
      enabled: validToken,
      retry: false,
      staleTime: Infinity,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
    },
  });
  const outbound = useStayOutboundFlow('share');

  const head =
    Platform.OS === 'web' ? (
      <Head>
        <meta name="robots" content="noindex, nofollow, noarchive" />
      </Head>
    ) : null;

  if (!validToken || query.isError) {
    const gone = !validToken || isNotFound(query.error);
    return (
      <SafeAreaView edges={['top', 'bottom']} style={{ flex: 1 }}>
        {head}
        <View
          testID={
            gone ? 'shared-itinerary-notfound' : 'shared-itinerary-failed'
          }
          className="flex-1 items-center justify-center gap-md bg-canvas px-lg"
        >
          <Text className="text-center font-noto-bold text-card-title font-bold text-ink">
            {gone
              ? '링크가 없거나 공유가 중단됐어요'
              : '일정을 불러오지 못했어요'}
          </Text>
          {gone ? null : (
            <Button
              testID="shared-itinerary-retry"
              variant="secondary"
              onPress={() => void query.refetch()}
            >
              다시 시도
            </Button>
          )}
        </View>
      </SafeAreaView>
    );
  }

  if (query.isPending) {
    return (
      <SafeAreaView edges={['top', 'bottom']} style={{ flex: 1 }}>
        {head}
        <View testID="shared-itinerary-loading" className="flex-1 bg-canvas" />
      </SafeAreaView>
    );
  }

  const { label, days, stays } = query.data;
  return (
    <SafeAreaView edges={['top', 'bottom']} style={{ flex: 1 }}>
      {head}
      <ScrollView
        testID="shared-itinerary-scroll"
        className="flex-1 bg-canvas"
        contentContainerClassName="gap-lg px-lg pb-2xl pt-lg"
      >
        <Text
          testID="shared-itinerary-label"
          className="font-noto-bold text-[22px] font-bold text-ink"
        >
          {label}
        </Text>
        {days.map((day) => (
          <View
            key={day.day}
            testID={`shared-itinerary-day-${day.day}`}
            className="gap-sm"
          >
            <Text className="font-noto-bold text-card-title font-bold text-ink">
              {`${day.day}일차`}
            </Text>
            {day.slots.map((slot, index) => (
              <SharedSlotRow
                key={`${day.day}-${index}`}
                slot={slot}
                testID={`shared-itinerary-slot-${day.day}-${index}`}
              />
            ))}
          </View>
        ))}
        {stays.length > 0 ? (
          <View testID="shared-itinerary-stays" className="gap-md">
            <Text className="font-noto-bold text-card-title font-bold text-ink">
              인기 숙소
            </Text>
            <CuratedStayRow
              testID="shared-itinerary-stays-row"
              items={stays}
              isSaved={() => false}
              onPressCard={(stay) =>
                outbound.request({
                  kind: 'stay',
                  stayId: stay.stayId,
                  source: curatedKey(stay).externalSource,
                })
              }
            />
          </View>
        ) : null}
        {/* v1 은 복사 기능이 없다 — 로그인으로만 보낸다(토큰은 쿼리로 실어 둔다). 로그인 상태면 (auth) 그룹이 닫혀 있어 버튼을 안 둔다. */}
        {isGuest ? (
          <Button
            testID="shared-itinerary-copy"
            onPress={guardPress(() =>
              router.push({
                pathname: '/(auth)/login',
                params: { share: token },
              })
            )}
          >
            내 걸로 복사
          </Button>
        ) : null}
      </ScrollView>
      {outbound.sheetProps !== null ? (
        <OtaChoiceSheet {...outbound.sheetProps} />
      ) : null}
    </SafeAreaView>
  );
}

function SharedSlotRow({
  slot,
  testID,
}: {
  slot: SharedSlot;
  testID: string;
}): ReactElement {
  const time = `${slot.startAt.slice(0, 5)}–${slot.endAt.slice(0, 5)}`;
  const meta = [slot.category, ...slot.tags].join(' · ');
  return (
    <View
      testID={testID}
      className="flex-row gap-[10px] rounded-card border border-hairline bg-canvas p-md"
    >
      <PoiPhoto
        imageUrl={slot.imageUrl}
        imageLicense={slot.imageLicense}
        surface="thumb"
        category={slot.category}
        cachePolicy="memory-disk"
        className="h-[72px] w-[72px] rounded-thumb"
      />
      <View className="flex-1 gap-[2px]">
        <Text className="font-noto text-label text-primary-text">{time}</Text>
        <Text className="font-noto-bold text-body font-bold text-ink">
          {slot.nameKo}
        </Text>
        <Text className="font-noto text-label text-muted">{meta}</Text>
        {slot.distanceRange ? (
          <Text className="font-noto text-label text-muted">
            {slot.distanceRange}
          </Text>
        ) : null}
      </View>
    </View>
  );
}
