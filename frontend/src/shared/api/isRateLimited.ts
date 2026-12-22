import { AxiosHeaders, isAxiosError } from 'axios';

/**
 * 429 = "요청 한도를 넘었다". `isNotFound`(404)·`isAlreadyRegistered`(409)와 같은 자리·같은 형태다.
 * 상태 코드로만 판정한다 — 코드명 분기는 `isGenerationDailyLimit` 소관이다. 네트워크 오류(`response` 없음)는 false — 응답을 못 받은 것은 한도가 아니다.
 */
export function isRateLimited(error: unknown): boolean {
  return isAxiosError(error) && error.response?.status === 429;
}

/**
 * 429 응답의 `Retry-After`(초) — 풀릴 때까지 남은 시간. 헤더가 없거나 음이 아닌 정수가 아니면(HTTP-date 꼴
 * 포함) null 이다: 호출부는 시각 없이 안내만 한다(헤더 부재로 안내가 깨지면 안 된다).
 * 헤더 대소문자는 axios 가 정규화한다(`AxiosHeaders`) — 목·실응답 모두 같은 읽기.
 */
export function retryAfterSeconds(error: unknown): number | null {
  if (!isAxiosError(error) || error.response === undefined) return null;
  const raw = AxiosHeaders.from(
    error.response.headers as ConstructorParameters<typeof AxiosHeaders>[0]
  ).get('retry-after');
  if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) return null;
  return Number(raw.trim());
}

/**
 * 생성 POST 의 일일 한도 = 429 + `error.code === 'GENERATION_DAILY_LIMIT'`(openapi·BE `ErrorCode`, TRIP-1314).
 * 일반 요청 한도 `RATE_LIMITED`(잠깐 막힘)·코드 없음·바디 파싱 불가는 false — 재시도로 풀리는 일반 실패로
 * 떨어진다(한도 얼굴을 조용히 띄우지 않는다, INV-4).
 */
export function isGenerationDailyLimit(error: unknown): boolean {
  if (!isRateLimited(error) || !isAxiosError(error)) return false;
  const data = error.response?.data as
    { error?: { code?: unknown } } | null | undefined;
  return data?.error?.code === 'GENERATION_DAILY_LIMIT';
}

/**
 * 공유 카드 문구 POST 의 하루 상한 = 429 + `error.code === 'SHARE_CARD_DAILY_LIMIT'`(TRIP-1605). 같은 429 인
 * `RATE_LIMITED`(같은 계정이 지금 문구를 짓는 중 — 몇 초 뒤 풀림)와 코드로만 갈린다. 코드 없음·바디 파싱 불가는 false.
 */
export function isShareCardDailyLimit(error: unknown): boolean {
  if (!isRateLimited(error) || !isAxiosError(error)) return false;
  const data = error.response?.data as
    { error?: { code?: unknown } } | null | undefined;
  return data?.error?.code === 'SHARE_CARD_DAILY_LIMIT';
}

/**
 * 여행 생성 POST 의 하루 상한 = 429 + `error.code === 'TRIP_CREATE_DAILY_LIMIT'`(backend #2145). 같은 429 인
 * `RATE_LIMITED`·코드 없음·바디 파싱 불가(게이트웨이 HTML 429 등)는 false — 재시도로 풀리는 일반 실패로 떨어진다.
 */
export function isTripCreateDailyLimit(error: unknown): boolean {
  if (!isRateLimited(error) || !isAxiosError(error)) return false;
  const data = error.response?.data as
    { error?: { code?: unknown } } | null | undefined;
  return data?.error?.code === 'TRIP_CREATE_DAILY_LIMIT';
}
