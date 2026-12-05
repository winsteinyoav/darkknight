declare module "libheif-js/libheif-wasm/libheif-bundle.mjs" {
  export interface LibHeifImageHandle {
    get_width(): number;
    get_height(): number;
    is_primary?: () => boolean;
    display(
      imageData: { data: Uint8ClampedArray; width: number; height: number },
      callback: (displayData: { data: Uint8ClampedArray; width: number; height: number } | null) => void
    ): void;
    free?: () => void;
  }

  export interface LibHeifDecoder {
    decoder?: unknown;
    decode(buffer: Uint8Array | ArrayBuffer): LibHeifImageHandle[];
  }

  export interface LibHeifModule {
    HeifDecoder: new () => LibHeifDecoder;
    heif_context_free?: (ctx: unknown) => void;
  }

  const factory: (() => LibHeifModule) | LibHeifModule;
  export default factory;
}
