/** Deterministic card projection (005 §2/§3). Implemented by the experience track; see contracts.ts. */
import type { Projector, ProjectorInput, CardModel } from './contracts.ts'

export class CardProjector implements Projector {
  project(_input: ProjectorInput): CardModel { throw new Error('not implemented') }
  toFeishuCard(_card: CardModel): Record<string, unknown> { throw new Error('not implemented') }
}
