// AudioWorkletGlobalScope is absent from lib.dom. Both engine worklets share
// these browser-provided globals; no installed @types package is required.
declare abstract class AudioWorkletProcessor {
  readonly port: MessagePort;
  abstract process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean;
}
declare function registerProcessor(
  name: string,
  // Each processor defines its own structured-clone options.
  processor: { readonly prototype: AudioWorkletProcessor },
): void;
declare const sampleRate: number;
declare const currentFrame: number;
