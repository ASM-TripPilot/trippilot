import { defineConfig } from '@playwright/test';

// 웹 핵심 흐름 E2E(`pnpm e2e:web`) — 이 워크트리의 Metro 웹(8090)과 로컬 백엔드(localhost:8080)만 쓴다. 준비물은 e2e/web/core-flow.e2e.ts 머리.
// Metro 는 늘 새로 띄운다(reuseExistingServer: false) — 다른 워크트리가 띄운 번들로 돈 결과를 이 브랜치의 통과로 찍지 않는다(e2e/run.mjs 와 같은 이유).
const WEB_PORT = 8090;

export default defineConfig({
  testDir: 'e2e/web',
  testMatch: '*.e2e.ts',
  // 일정 생성(fake AI)·지역 선택 10번이 든 흐름이라 넉넉히 — 한 단계의 대기는 아래 expect 시간이 따로 막는다.
  timeout: 5 * 60_000,
  expect: { timeout: 30_000 },
  workers: 1,
  outputDir: process.env.OUT ?? 'e2e/web/.out',
  reporter: [['list']],
  use: {
    baseURL: `http://localhost:${WEB_PORT}`,
    viewport: { width: 390, height: 844 },
    locale: 'ko-KR',
    timezoneId: 'Asia/Seoul',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    // 운영 요청 0 그물의 일부 — 워커가 가로챈 요청은 context.route 가 보지 못한다.
    serviceWorkers: 'block',
  },
  webServer: {
    command: `pnpm exec expo start --web --port ${WEB_PORT}`,
    url: `http://localhost:${WEB_PORT}`,
    reuseExistingServer: false,
    timeout: 5 * 60_000,
    env: {
      CI: '1',
      EXPO_OFFLINE: '1',
      EXPO_PUBLIC_API_BASE_URL: 'http://localhost:8080',
    },
  },
});
