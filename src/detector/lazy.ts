import type { RawDetection } from '../types.js';
import type { DetectorBackend } from './types.js';
import type { DetectorInfo } from './select.js';

/**
 * The detector of this process, loaded when first needed. While `allowed()` is false (placement
 * operator-pc) nothing is loaded and nothing is analysed here, whoever asks.
 */
export class LazyDetector implements DetectorBackend {
  /** Mutated in place, so /health shows what is loaded now. */
  readonly info: DetectorInfo = { name: 'none', reason: 'detection runs on the operator PC; no model is loaded here' };
  private backend: Promise<DetectorBackend> | null = null;

  constructor(
    private readonly load: () => Promise<{ detector: DetectorBackend; info: DetectorInfo }>,
    private readonly allowed: () => boolean
  ) {}

  get name(): string {
    return this.info.name;
  }

  ensure(): Promise<DetectorBackend> {
    this.backend ??= this.load().then(({ detector, info }) => {
      delete this.info.reason;
      Object.assign(this.info, info);
      return detector;
    });
    return this.backend;
  }

  async detect(frame?: unknown): Promise<RawDetection[]> {
    if (!this.allowed()) return [];
    return (await this.ensure()).detect(frame);
  }

  async close(): Promise<void> {
    if (this.backend) await (await this.backend).close?.();
  }
}
