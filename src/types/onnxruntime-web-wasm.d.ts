declare module 'onnxruntime-web/wasm' {
  export interface OrtTensor {
    readonly dims: readonly number[]
    readonly data: Float32Array | Uint8Array | Int32Array
  }

  export const Tensor: {
    new (type: 'float32', data: Float32Array, dims: readonly number[]): OrtTensor
  }

  export interface InferenceSession {
    readonly inputNames: readonly string[]
    readonly outputNames: readonly string[]
    run(feeds: Record<string, OrtTensor>): Promise<Record<string, OrtTensor>>
    release(): Promise<void>
  }

  export const InferenceSession: {
    create(
      buffer: Uint8Array,
      options?: { executionProviders?: readonly string[] },
    ): Promise<InferenceSession>
  }

  export const env: {
    wasm: {
      wasmPaths?: string | Record<string, string>
      numThreads?: number
      proxy?: boolean
    }
  }
}
