-- 클릭이 어느 화면에서 나왔나 — 앱이 아웃바운드에 `?src=` 로 싣는 화면 이름(explore·search·itinerary·push …).
--
-- 왜: 숙소 링크 노출을 늘리는 작업(인기 숙소 도시 확대·출발 전 푸시·일정 화면 줄)의 효과를 잴 근거가 없다.
-- 트립닷컴 전환 리포트는 trip_sub1(=click_id)을 되돌려 주므로, 이 칸 하나로 예약 → 클릭 → 화면이 이어진다.
-- 트립닷컴 URL 에는 아무것도 더 싣지 않는다 — 파라미터 조합이 귀속을 좌우한 실측이 있다(trip_sub3, 2026-10-01).
--
-- 어휘는 닫지 않는다 — 화면이 늘 때마다 서버 배포를 요구하지 않게. 대신 모양만 제한해 익명 경로의 자유 문자열이
-- 지표를 오염시키지 않게 한다. 모양이 틀린 값은 서비스가 버리고(NULL) 이동은 그대로다 — 이 CHECK 는 마지막 방어선.
-- NULL = 출처 없이 온 클릭(이 칸 이전 행 전부 · src 를 안 싣는 옛 앱).
ALTER TABLE affiliate_click ADD COLUMN source varchar(30);

ALTER TABLE affiliate_click ADD CONSTRAINT ck_affiliate_click_source_shape
  CHECK (source IS NULL OR source ~ '^[a-z0-9_-]{1,30}$');
