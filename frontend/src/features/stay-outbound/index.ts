// 순수 뷰는 index.view 가 정본이고, 여기엔 네트워크 훅을 더한다.
export * from './index.view';

export { useStayOutboundFlow } from './model/useStayOutboundFlow';
export { OUTBOUND_SRCS } from './model/stayOutbound';
export type { OutboundSrc, OutboundTripQuery } from './model/stayOutbound';
