-- 일정 공유 링크(비로그인 읽기 전용 열람) — 켜기/끄기와 유입 집계.
--
-- trip_share 는 **trip 에** 매단다(itinerary 가 아니라). 일정은 편집·재생성마다 DELETE→INSERT 로 통째 교체되므로
-- itinerary_id FK 를 걸면 편집 한 번에 링크가 죽는다(anti-patterns "부모가 삭제 후 재삽입으로 교체되는 테이블").
-- 여행이 소프트 삭제(deleted_at)되면 이 행은 남는다 — 공개 읽기가 `TripOwnerFacade.findOwnedPeriod`(삭제 제외)로 한 번 더 거른다.
-- 계정 삭제는 trip → trip_share 로 연쇄된다.
--
-- 토큰은 **해시(SHA-256 hex)만** 저장한다 — DB 가 새도 링크가 복원되지 않는다. 대가: 링크를 다시 보여줄 수 없다
-- (재발급만 된다). 여행당 한 행(UNIQUE) — 다시 켜면 행을 갈아 끼워 옛 링크가 즉시 죽는다.
-- destination_label·region_code 는 켤 때의 스냅숏이다: 공개 읽기가 trip 모듈의 계정 스코프 조회를 타지 않게 한다.
CREATE TABLE trip_share (
  share_id          uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
  trip_id           uuid         NOT NULL UNIQUE REFERENCES trip(trip_id) ON DELETE CASCADE,
  token_hash        char(64)     NOT NULL UNIQUE,
  destination_label varchar(120) NOT NULL,
  region_code       varchar(10),
  created_at        timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT ck_trip_share_hash_shape CHECK (token_hash ~ '^[0-9a-f]{64}$')
);

-- 열람 집계 — 개인 식별 정보가 없다(IP·UA 를 저장하지 않는다). share_id 에 FK 를 걸지 않는다:
-- 링크를 끄거나 다시 켜도(행 교체) 집계는 남아야 한다 — affiliate_click.stay_id 와 같은 이유.
-- 어휘는 닫지 않고 모양만 거른다(V2.96 ck_affiliate_click_source_shape 와 같은 규칙). 모양이 틀린 값은 서비스가 버린다(NULL).
CREATE TABLE share_view (
  view_id      bigserial    PRIMARY KEY,
  share_id     uuid         NOT NULL,
  src          varchar(30),
  utm_source   varchar(40),
  utm_medium   varchar(40),
  utm_campaign varchar(40),
  viewed_at    timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT ck_share_view_src_shape CHECK (src IS NULL OR src ~ '^[a-z0-9_-]{1,30}$'),
  CONSTRAINT ck_share_view_utm_shape CHECK (
    (utm_source   IS NULL OR utm_source   ~ '^[a-z0-9_-]{1,40}$') AND
    (utm_medium   IS NULL OR utm_medium   ~ '^[a-z0-9_-]{1,40}$') AND
    (utm_campaign IS NULL OR utm_campaign ~ '^[a-z0-9_-]{1,40}$'))
);
CREATE INDEX ix_share_view_share_viewed ON share_view (share_id, viewed_at);
