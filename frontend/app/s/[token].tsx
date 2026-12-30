import { useLocalSearchParams } from 'expo-router';

import { SharedItineraryPage } from '@/pages/itinerary/shared-itinerary';

/**
 * 공유 일정 열람 `s/[token]` — 비로그인 읽기 전용. 얇은 라우트, 배선은 `pages/itinerary/shared-itinerary` 가 진다.
 * 어느 `Stack.Protected` 에도 넣지 않았다 — 그래서 로그인·온보딩 게이트가 어느 쪽이든 링크가 그대로 열린다(`terms/[termsType]` 와 같은 길).
 * 유입 채널 쿼리(src·utm_*)는 그대로 서버 열람 집계로 넘긴다.
 */
export default function SharedItineraryRoute() {
  const params = useLocalSearchParams<{
    token?: string;
    src?: string;
    utm_source?: string;
    utm_medium?: string;
    utm_campaign?: string;
  }>();
  return (
    <SharedItineraryPage
      token={params.token ?? ''}
      tracking={{
        src: params.src,
        utm_source: params.utm_source,
        utm_medium: params.utm_medium,
        utm_campaign: params.utm_campaign,
      }}
    />
  );
}
