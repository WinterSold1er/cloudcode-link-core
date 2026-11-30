import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  ProtobufWriter,
  decodeProcessQueryResponse,
} from '../src/gemini-app/proto.ts'
import { mapRobinResponsesToChunks } from '../src/gemini-app/stream-mapper.ts'
import { GeminiAppClient } from '../src/gemini-app/client.ts'
import { RobinStreamingState, type ProcessQueryResponse } from '../src/gemini-app/types.ts'

function encodeExt1003Candidate(opts: { f2Text?: string; f7Text?: string }): Uint8Array {
  const w = new ProtobufWriter()
  if (opts.f2Text !== undefined) {
    const f2 = new ProtobufWriter()
    f2.writeString(1, opts.f2Text)
    w.writeMessage(2, f2.toUint8Array())
  }
  if (opts.f7Text !== undefined) {
    w.writeString(7, opts.f7Text)
  }
  return w.toUint8Array()
}

function encodeExt1003Response(candidates: Array<{ f2Text?: string; f7Text?: string }>): Uint8Array {
  const bard = new ProtobufWriter()
  for (const cand of candidates) {
    bard.writeMessage(1, encodeExt1003Candidate(cand))
  }
  const ext1003 = new ProtobufWriter()
  ext1003.writeMessage(1, bard.toUint8Array())

  const root = new ProtobufWriter()
  root.writeMessage(1003, ext1003.toUint8Array())
  return root.toUint8Array()
}

async function* toAsyncIterable<T>(items: T[]): AsyncIterable<T> {
  for (const item of items) {
    yield item
  }
}

test('mapRobinResponsesToChunks handles monotonic fullText streaming', async () => {
  const responses: ProcessQueryResponse[] = [
    {
      chatHistoryOutput: { fullText: 'Hello' },
      streamingState: RobinStreamingState.IN_PROGRESS,
    },
    {
      chatHistoryOutput: { fullText: 'Hello, world' },
      streamingState: RobinStreamingState.IN_PROGRESS,
    },
    {
      chatHistoryOutput: { fullText: 'Hello, world!' },
      streamingState: RobinStreamingState.FINISHED,
    },
  ]

  const deltas: string[] = []
  for await (const chunk of mapRobinResponsesToChunks(toAsyncIterable(responses))) {
    if (chunk.type === 'text-delta') {
      deltas.push(String(chunk.text))
    }
  }

  assert.deepEqual(deltas, ['Hello', ', world', '!'])
  assert.equal(deltas.join(''), 'Hello, world!')
})

test('mapRobinResponsesToChunks handles non-monotonic fullText revisions without dropping characters', async () => {
  // Simulates speculative markdown fence "\n\n```\n" inserted mid-stream and then removed/revised
  const responses: ProcessQueryResponse[] = [
    {
      chatHistoryOutput: { fullText: 'Here is code:\n\n```\nconst x = 1' },
      streamingState: RobinStreamingState.IN_PROGRESS,
    },
    {
      // Speculative fence removed and text revised from offset 13 onward
      chatHistoryOutput: { fullText: 'Here is code: `const x = 1`' },
      streamingState: RobinStreamingState.IN_PROGRESS,
    },
    {
      chatHistoryOutput: { fullText: 'Here is code: `const x = 1` and more.' },
      streamingState: RobinStreamingState.FINISHED,
    },
  ]

  const deltas: string[] = []
  for await (const chunk of mapRobinResponsesToChunks(toAsyncIterable(responses))) {
    if (chunk.type === 'text-delta') {
      deltas.push(String(chunk.text))
    }
  }

  // LCP of "Here is code:\n\n```\nconst x = 1" and "Here is code: `const x = 1`" is "Here is code:" (13 chars)
  assert.deepEqual(deltas, [
    'Here is code:\n\n```\nconst x = 1',
    ' `const x = 1`',
    ' and more.',
  ])
})

test('GeminiAppClient.processQuery returns exact final fullText even after speculative revisions', async () => {
  const frame1 = encodeExt1003Response([{ f2Text: 'Answer:\n\n```\n42' }])
  const frame2 = encodeExt1003Response([{ f2Text: 'Answer: 42' }])

  const client = new GeminiAppClient(
    { token: 'test-token' },
    async () => ({
      frames: toAsyncIterable([frame1, frame2]),
    }),
  )

  const result = await client.processQuery({
    sessionInput: { textPrompt: 'What is the answer?' },
  })

  assert.equal(result.text, 'Answer: 42')
  assert.equal(result.response.chatHistoryOutput?.fullText, 'Answer: 42')
})

test('decodeProcessQueryResponse selects primary candidate (candidates[0]) and consistent text field', () => {
  const payload = encodeExt1003Response([
    { f2Text: 'Primary candidate text', f7Text: 'Secondary formatted f7' },
    { f2Text: 'Second candidate should be ignored' },
  ])

  const decoded = decodeProcessQueryResponse(payload)
  assert.equal(decoded.chatHistoryOutput?.fullText, 'Primary candidate text')

  // Falls back to f7Text only when f2Text is absent or empty
  const fallbackPayload = encodeExt1003Response([
    { f2Text: '', f7Text: 'Fallback f7 text' },
    { f2Text: 'Second candidate ignored' },
  ])
  const decodedFallback = decodeProcessQueryResponse(fallbackPayload)
  assert.equal(decodedFallback.chatHistoryOutput?.fullText, 'Fallback f7 text')
})
