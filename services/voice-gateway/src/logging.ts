/**
 * The logger server.ts hands to `createGatewayServer`. `createGatewayServer` puts its own `req`
 * serializer on whatever this returns, so the stream route's request log is the method and the fixed
 * route name and nothing else (ADR 0009, plan 4.1). The optional stream exists so a test can build the
 * gateway exactly the way server.ts does and capture every line.
 */
export function gatewayLogger(stream?: NodeJS.WritableStream): true | { stream: NodeJS.WritableStream } {
  return stream ? { stream } : true;
}
