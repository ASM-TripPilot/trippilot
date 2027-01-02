import { useState, type ReactElement } from 'react';
import { Share, Text, View } from 'react-native';
import { useQueryClient } from '@tanstack/react-query';

import {
  getGetTripsTripIdShareQueryKey,
  useDeleteTripsTripIdShare,
  useGetTripsTripIdShare,
  usePostTripsTripIdShare,
} from '@/shared/api/index.hooks';
import { copyText } from '@/shared/clipboard';
import { Button } from '@/shared/ui/Button';
import { showToast } from '@/shared/ui/Toast';

/** 공유 페이지가 열리는 웹 주소 — 링크는 `{웹}/s/{token}`. 운영 웹(`app.trippilot.co.kr`)이 서빙한다. */
const SHARE_WEB_ORIGIN = 'https://app.trippilot.co.kr';

/**
 * 일정 공유 링크 켜기/끄기 카드 — 일정이 끝까지 생성된(COMPLETE) 화면에서만 단다.
 *
 * 서버는 토큰을 해시로만 가져 **링크는 만든 응답에서 한 번만** 보인다. 그래서 만든 직후 이 컴포넌트 상태로만 링크를 들고
 * (저장·캐시에 안 둔다) 공유 창이 안 열려도 다시 공유할 수 있게 글자로 보인다. 화면을 떠나면 사라지고, 잃으면 다시 만든다(옛 링크는 즉시 죽는다).
 * 실패는 침묵하지 않는다(INV-4) — 토스트.
 */
export function ShareLinkCard({ tripId }: { tripId: string }): ReactElement {
  const queryClient = useQueryClient();
  const status = useGetTripsTripIdShare(tripId);
  const [freshUrl, setFreshUrl] = useState<string | null>(null);
  const create = usePostTripsTripIdShare();
  const remove = useDeleteTripsTripIdShare();
  const statusKey = getGetTripsTripIdShareQueryKey(tripId);

  async function shareUrl(url: string): Promise<void> {
    try {
      await Share.share({ message: url });
    } catch {
      showToast({
        message: '공유 창을 열지 못했어요. 아래 링크를 복사해 주세요',
        testID: 'itinerary-share-open-failed',
      });
    }
  }

  // 웹은 공유 창이 없는 브라우저가 많다(데스크톱) — 복사가 주 경로다. 웹 복사는 사용자 클릭 안에서만 허용돼 `copyText` 가 첫 동작이다(앞에 await 없음).
  // 복사되지 않았는데 「복사했어요」를 띄우지 않는다(INV-4) — false·reject 모두 실패 토스트 하나, 링크 글자는 그대로 남는다.
  async function handleCopy(url: string): Promise<void> {
    let copied = false;
    try {
      copied = await copyText(url);
    } catch {
      copied = false;
    }
    showToast(
      copied
        ? { message: '링크를 복사했어요', testID: 'itinerary-share-copied' }
        : {
            message: '복사하지 못했어요. 아래 링크를 직접 선택해 복사해 주세요',
            testID: 'itinerary-share-copy-failed',
          }
    );
  }

  function handleCreate(): void {
    create.mutate(
      { tripId },
      {
        onSuccess: (link) => {
          const url = `${SHARE_WEB_ORIGIN}/s/${link.token}`;
          setFreshUrl(url);
          void queryClient.invalidateQueries({ queryKey: statusKey });
          void shareUrl(url);
        },
        onError: () =>
          showToast({
            message: '링크를 만들지 못했어요. 잠시 후 다시 시도해 주세요',
            testID: 'itinerary-share-create-failed',
          }),
      }
    );
  }

  function handleRemove(): void {
    remove.mutate(
      { tripId },
      {
        onSuccess: () => {
          setFreshUrl(null);
          void queryClient.invalidateQueries({ queryKey: statusKey });
        },
        onError: () =>
          showToast({
            message: '공유를 끄지 못했어요. 잠시 후 다시 시도해 주세요',
            testID: 'itinerary-share-remove-failed',
          }),
      }
    );
  }

  // 켜짐 여부를 모르는 동안(조회 중·실패)은 카드를 그리지 않는다 — 꺼진 것으로 짐작해 "링크 만들기"를 보이면 켜진 링크를 모르고 갈아 끼운다.
  if (!status.isSuccess) return <View testID="itinerary-share-hidden" />;
  const enabled = status.data.enabled;
  const busy = create.isPending || remove.isPending;

  return (
    <View
      testID="itinerary-share-card"
      className="gap-sm rounded-card border border-hairline bg-canvas p-md"
    >
      <Text className="font-noto-bold text-body font-bold text-ink">
        {enabled ? '링크로 공유 중이에요' : '링크로 일정 공유'}
      </Text>
      <Text className="font-noto text-label text-muted">
        {enabled
          ? '링크를 잃어버렸다면 다시 만들 수 있어요. 다시 만들면 이전 링크는 바로 열리지 않아요.'
          : '링크를 받은 사람은 로그인 없이 일정을 볼 수 있어요. 이름·날짜·숙소·방문 기록은 보이지 않아요.'}
      </Text>
      {freshUrl !== null ? (
        <Text
          testID="itinerary-share-url"
          selectable
          className="font-noto text-label text-primary-text"
        >
          {freshUrl}
        </Text>
      ) : null}
      {freshUrl !== null ? (
        <Button
          testID="itinerary-share-copy"
          size="md"
          variant="primary"
          disabled={busy}
          onPress={() => void handleCopy(freshUrl)}
        >
          링크 복사
        </Button>
      ) : null}
      {freshUrl !== null ? (
        <Button
          testID="itinerary-share-again"
          size="md"
          variant="secondary"
          disabled={busy}
          onPress={() => void shareUrl(freshUrl)}
        >
          링크 공유하기
        </Button>
      ) : null}
      <Button
        testID="itinerary-share-create"
        size="md"
        variant={enabled ? 'secondary' : 'primary'}
        disabled={busy}
        onPress={handleCreate}
      >
        {enabled ? '링크 다시 만들기' : '링크 만들기'}
      </Button>
      {enabled ? (
        <Button
          testID="itinerary-share-remove"
          size="md"
          variant="secondary"
          disabled={busy}
          onPress={handleRemove}
        >
          공유 끄기
        </Button>
      ) : null}
    </View>
  );
}
