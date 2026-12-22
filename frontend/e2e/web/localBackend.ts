// 웹 E2E 의 로컬 백엔드 손잡이 — localhost:8080(bootRun fake 모드)과 로컬 DB(trippilot-db 컨테이너)만 만진다.
// 로그인은 Maestro 러너(e2e/run.mjs)와 같은 길이다: 앱에 우회 경로를 두지 않고, DB 에 새 계정과 refresh_session 을 심어
// /auth/token/refresh 로 진짜 토큰을 받는다. 테스트마다 새 계정이라 하루 생성 한도(20)·AI 한도가 다음 테스트로 새지 않는다.
// 만든 계정은 실행이 끝나면 지운다(deleteCreatedAccounts) — 로컬 DB 에 테스트 계정·여행이 쌓이지 않게.
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';

const LOCAL_API = 'http://localhost:8080/api/v1';

const sql = (q: string): string =>
  execFileSync(
    'docker',
    [
      'exec',
      'trippilot-db',
      'psql',
      '-U',
      'postgres',
      '-d',
      'trippilot',
      '-Atqc',
      q,
    ],
    { encoding: 'utf8' }
  ).trim();

async function call<T = unknown>(
  method: string,
  path: string,
  token: string | null,
  body?: unknown
): Promise<T> {
  const res = await fetch(LOCAL_API + path, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok)
    throw new Error(`${method} ${path} → ${res.status} ${text.slice(0, 300)}`);
  return (text ? JSON.parse(text) : null) as T;
}

export interface Tokens {
  accessToken: string;
  refreshToken: string;
}

const created: string[] = [];

/** 약관 동의·닉네임·온보딩까지 마친 새 계정과 그 토큰. */
export async function newAccount(): Promise<
  Tokens & { accountId: string }
> {
  const accountId = sql(
    `INSERT INTO app.account (age_method, age_confirmed_at, verified_at) VALUES ('SELF_DECLARED', now(), now()) RETURNING account_id`
  ).split('\n')[0];
  created.push(accountId);
  const raw = randomBytes(32).toString('base64url');
  const hash = createHash('sha256').update(raw).digest('hex');
  sql(
    `INSERT INTO app.refresh_session (account_id, device_id, token_hash, chain_id, expires_at) VALUES ('${accountId}', 'e2e-web', '${hash}', gen_random_uuid(), now() + interval '1 day')`
  );
  const tokens = await call<Tokens>('POST', '/auth/token/refresh', null, {
    refreshToken: raw,
  });
  const t = tokens.accessToken;
  // 약관 버전은 서버 현행을 읽는다 — 박아 두면 개정(예: 개인정보 처리방침 1.1) 뒤 400 이다.
  const terms = await call<{ termsType: string; version: string }[]>(
    'GET',
    '/terms',
    null
  );
  await call('POST', '/me/consents', t, {
    consents: terms
      .filter((term) =>
        ['TERMS_OF_SERVICE', 'PRIVACY_POLICY', 'LOCATION_TERMS'].includes(
          term.termsType
        )
      )
      .map((term) => ({
        termsType: term.termsType,
        termsVersion: term.version,
        action: 'GRANT',
      })),
  });
  await call('PATCH', '/me/profile/nickname', t, {
    nickname: `e2e${randomBytes(3).toString('hex')}`,
  });
  await call('POST', '/onboarding/complete', t);
  return { ...tokens, accountId };
}

/** 이 계정의 여행 수(지운 것 포함 — 하루 상한이 세는 것과 같은 행). */
export const tripCount = (accountId: string): number =>
  Number(sql(`SELECT count(*) FROM app.trip WHERE account_id = '${accountId}'`));

/**
 * 이번 실행이 만든 계정을 지운다. 여행·세션·알림 등은 계정 FK 의 CASCADE 로 같이 지워진다. 동의 기록과 위치 법정 로그는 FK 가 없는
 * append-only 표라(앱 역할엔 DELETE 가 없다) 로컬 슈퍼유저로 따로 지운다. 하루 생성 상한은 지운 여행도 세므로 여행이 아니라 계정째다.
 */
export function deleteCreatedAccounts(): void {
  if (!created.length) return;
  const ids = created.splice(0).map((id) => `'${id}'`).join(',');
  sql(
    `DELETE FROM app.consent_record WHERE account_id IN (${ids}); DELETE FROM app.location_legal_log WHERE account_id IN (${ids}); DELETE FROM app.account WHERE account_id IN (${ids})`
  );
}

/** 하루 생성 상한까지 여행을 API 로 채운다(지운 여행도 세는 서버 규칙이라 만들기만 하면 된다). */
export async function fillDailyTrips(
  token: string,
  count: number,
  startDate: string
): Promise<void> {
  for (let i = 0; i < count; i++) {
    await call('POST', '/trips', token, {
      title: `E2E 채움 ${i + 1}`,
      startDate,
      endDate: startDate,
      party: 1,
      preferenceSnapshot: {},
      destinations: [{ seq: 0, region: '부산', nights: 0 }],
    });
  }
}

/**
 * 시작 전 확인 — 로컬 백엔드가 떠 있고, 웹 출처(Metro)를 CORS 로 받아 주는지. 어긋나면 브라우저에선 요청마다 CORS 로 조용히
 * 실패해 화면 단언이 엉뚱한 곳에서 깨지므로 여기서 이유를 말하고 멈춘다.
 */
export async function assertLocalStack(webOrigin: string): Promise<void> {
  const res = await fetch(`${LOCAL_API}/terms`, {
    headers: { Origin: webOrigin },
  }).catch(() => null);
  if (!res?.ok)
    throw new Error(
      `로컬 백엔드(${LOCAL_API})가 응답하지 않는다 — docker start trippilot-db trippilot-redis 후 backend 에서 bootRun(또는 bootJar 실행)`
    );
  if (res.headers.get('access-control-allow-origin') !== webOrigin)
    throw new Error(
      `로컬 백엔드가 웹 출처 ${webOrigin} 을 CORS 로 받지 않는다 — CORS_ALLOWED_ORIGINS=${webOrigin} 로 다시 띄운다`
    );
}
