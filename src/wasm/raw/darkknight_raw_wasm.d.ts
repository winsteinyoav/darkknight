/* tslint:disable */
/* eslint-disable */

export class RawDecodeOutput {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    pixels_len(): number;
    /**
     * Direct pointer into WASM linear memory (zero-clone handoff; call `.free()` after reading).
     */
    pixels_ptr(): number;
    readonly as_shot_kelvin: number;
    readonly height: number;
    readonly is_16bit: boolean;
    readonly make: string;
    readonly model: string;
    readonly orientation: number;
    readonly width: number;
}

/**
 * Develops an owned RAW byte buffer in WASM.
 * `mode`: `0` = Half8 (RGBA8 proxy), `1` = Full8 (RGBA8 full-res), `2` = Full16 (RGB16 LE).
 */
export function develop_raw(bytes: Uint8Array | number[], mode: number): RawDecodeOutput;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_rawdecodeoutput_free: (a: number, b: number) => void;
    readonly develop_raw: (a: number, b: number, c: number) => [number, number, number];
    readonly rawdecodeoutput_as_shot_kelvin: (a: number) => number;
    readonly rawdecodeoutput_height: (a: number) => number;
    readonly rawdecodeoutput_is_16bit: (a: number) => number;
    readonly rawdecodeoutput_make: (a: number) => [number, number];
    readonly rawdecodeoutput_model: (a: number) => [number, number];
    readonly rawdecodeoutput_orientation: (a: number) => number;
    readonly rawdecodeoutput_pixels_len: (a: number) => number;
    readonly rawdecodeoutput_pixels_ptr: (a: number) => number;
    readonly rawdecodeoutput_width: (a: number) => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
