import { channel } from 'node:diagnostics_channel'
import { fileURLToPath } from 'node:url'
import { Code, ConnectError, createClient } from '@connectrpc/connect'
import { createConnectTransport, Http2SessionManager } from '@connectrpc/connect-node'
import { createServiceRpcClient } from '@faifoapp/ketjs'
import { Client, credentials, Metadata, status } from '@grpc/grpc-js'
import { loadSync } from '@grpc/proto-loader'
import { Benchmark } from './benchmark_pb.mjs'
import { credential, signature } from './workload.mjs'

const grpcService = loadSync(fileURLToPath(new URL('./benchmark.proto', import.meta.url)))[
  'benchmark.v1.Benchmark'
]
const undiciConnected = channel('undici:client:connected')
const failure = (code) => ({ code })

export function createCaller(protocol, ports, timeoutMs, token = credential) {
  if (protocol === 'http-json') {
    const client = createServiceRpcClient({
      benchmark: {
        url: `http://127.0.0.1:${ports.http}`,
        credential: token,
        allowInsecureHttp: true,
        timeoutMs,
      },
    })
    let opened = 0
    const count = () => opened++
    undiciConnected.subscribe(count)
    return {
      async call(request) {
        const result = await client.call('benchmark', signature(request.method), request.input, {
          idempotencyKey: request.idempotencyKey,
          correlationId: request.correlationId,
          traceparent: request.traceparent,
        })
        return result.ok ? result.value : failure(result.error.code)
      },
      connections: () => opened,
      close: () => undiciConnected.unsubscribe(count),
    }
  }

  const headersFor = ({ idempotencyKey, correlationId, traceparent }) => ({
    authorization: `Bearer ${token}`,
    'x-ket-correlation-id': correlationId,
    traceparent,
    ...(idempotencyKey === undefined ? {} : { 'idempotency-key': idempotencyKey }),
  })
  const address = `127.0.0.1:${ports.h2}`
  if (protocol === 'connect-json') {
    const baseUrl = `http://${address}`
    const sessionManager = new Http2SessionManager(baseUrl)
    const client = createClient(
      Benchmark,
      createConnectTransport({ baseUrl, sessionManager, httpVersion: '2', useBinaryFormat: false }),
    )
    return {
      async call(request) {
        try {
          return await client[request.method](request.input, { headers: headersFor(request), timeoutMs })
        } catch (error) {
          if (!(error instanceof ConnectError)) throw error
          return failure(
            error.metadata.get('x-ket-rpc-code') ??
              (error.code === Code.DeadlineExceeded ? 'deadline_exceeded' : `connect_${error.code}`),
          )
        }
      },
      close: () => sessionManager.abort(),
    }
  }

  if (protocol !== 'grpc-protobuf') throw new Error('Unknown benchmark protocol')
  const client = new Client(address, credentials.createInsecure(), { 'grpc.enable_retries': 0 })
  return {
    call(request) {
      const method = grpcService[Benchmark.method[request.method].name]
      const metadata = new Metadata()
      for (const [key, value] of Object.entries(headersFor(request))) metadata.set(key, value)
      return new Promise((resolve) => {
        client.makeUnaryRequest(
          method.path,
          method.requestSerialize,
          method.responseDeserialize,
          request.input,
          metadata,
          { deadline: Date.now() + timeoutMs },
          (error, result) =>
            resolve(
              error
                ? failure(
                    error.metadata.get('x-ket-rpc-code')[0] ??
                      (error.code === status.DEADLINE_EXCEEDED ? 'deadline_exceeded' : `grpc_${error.code}`),
                  )
                : result,
            ),
        )
      })
    },
    close: () => client.close(),
  }
}
