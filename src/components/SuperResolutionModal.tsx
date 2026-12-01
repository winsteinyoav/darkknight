import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle, CheckCircle2, Cpu, Loader2, Sparkles, Trash2, Upload, X,
} from "lucide-react";
import type { PhotoRecord } from "../types/photo";
import {
  DEFAULT_SUPER_RES_OPTIONS, OnnxModelInfo, SuperResPixelResult, SuperResScale,
  SuperResolutionOptions, clampStrength100, clampSuperResolutionOptions,
} from "../types/enhanceTypes";
import { validateOnnxModelBuffer } from "../engine/superResEngine";
import {
  SuperResCancelledError, SuperResWorkerTaskHandle, runSuperResInWorker,
} from "../engine/superResWorkerClient";
import {
  SuperResDimensionsCard, SuperResPreviewPane, useSuperResPreviewSource,
} from "./SuperResPreviewPane";

const ONNX_HEADER_SLICE_BYTES = 256 * 1024;
const PROGRESS_BOX_STYLE: React.CSSProperties = {
  display: "flex", flexDirection: "column", gap: "6px", padding: "8px 10px",
  background: "#1f1f1f", border: "1px solid #323232", borderRadius: "5px",
};
const PROGRESS_HEADER_STYLE: React.CSSProperties = {
  display: "flex", alignItems: "center", justifyContent: "space-between",
  fontSize: "11px", fontWeight: 500, color: "#d8d8d8",
};
const PROGRESS_TRACK_STYLE: React.CSSProperties = {
  width: "100%", height: "6px", background: "#141414",
  border: "1px solid #323232", borderRadius: "3px", overflow: "hidden",
};

export interface SuperResolutionModalProps {
  isOpen: boolean;
  photo: PhotoRecord | null;
  previewUrl?: string | null;
  previewImageData?: ImageData | null;
  onClose: () => void;
  onConfirm: (options: SuperResolutionOptions, onnxInfo?: OnnxModelInfo | null) => Promise<void> | void;
  initialOptions?: Partial<SuperResolutionOptions>;
}

const StrengthSlider: React.FC<{
  id: string; label: string; title: string; valueTestId: string; sliderTestId: string;
  value: number; defaultValue: number; disabled: boolean; onChange: (value: number) => void;
}> = ({ id, label, title, valueTestId, sliderTestId, value, defaultValue, disabled, onChange }) => (
  <div className="form-field super-res-slider-field">
    <div className="form-label-row">
      <label htmlFor={id} className="form-label" onDoubleClick={() => onChange(defaultValue)} title={title}>
        {label}
      </label>
      <span data-testid={valueTestId} className="form-value tabular-nums" onDoubleClick={() => onChange(defaultValue)}>
        {value}
      </span>
    </div>
    <input
      id={id} type="range" data-testid={sliderTestId} min={0} max={100} step={1}
      value={value} disabled={disabled} className="dk-range"
      onChange={(e) => onChange(clampStrength100(Number(e.target.value), defaultValue))}
      onDoubleClick={() => onChange(defaultValue)}
    />
  </div>
);

export const SuperResolutionModal: React.FC<SuperResolutionModalProps> = ({
  isOpen, photo, previewUrl, previewImageData, onClose, onConfirm, initialOptions,
}) => {
  const defaults = useMemo(
    () => clampSuperResolutionOptions(initialOptions ?? DEFAULT_SUPER_RES_OPTIONS),
    [initialOptions]
  );

  const [scale, setScale] = useState<SuperResScale>(defaults.scale);
  const [denoiseStrength, setDenoiseStrength] = useState<number>(defaults.denoiseStrength);
  const [sharpenStrength, setSharpenStrength] = useState<number>(defaults.sharpenStrength);
  const [splitPercent, setSplitPercent] = useState<number>(50);
  const [onnxInfo, setOnnxInfo] = useState<OnnxModelInfo | null>(null);
  const [isProcessing, setIsProcessing] = useState<boolean>(false);
  const [progressPercent, setProgressPercent] = useState<number>(0);
  const [progressLabel, setProgressLabel] = useState<string>("");
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [enhancedCrop, setEnhancedCrop] = useState<SuperResPixelResult | null>(null);

  const { sourceCrop, previewFullRef } = useSuperResPreviewSource(isOpen, previewUrl, previewImageData);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const previewTaskRef = useRef<SuperResWorkerTaskHandle | null>(null);
  const confirmTaskRef = useRef<SuperResWorkerTaskHandle | null>(null);
  const confirmCancelledRef = useRef<boolean>(false);

  const cancelActiveWorkers = useCallback(() => {
    confirmCancelledRef.current = true;
    confirmTaskRef.current?.cancel();
    confirmTaskRef.current = null;
    previewTaskRef.current?.cancel();
    previewTaskRef.current = null;
  }, []);

  const handleCancel = useCallback(() => {
    cancelActiveWorkers();
    setIsProcessing(false);
    setProgressPercent(0);
    setProgressLabel("");
    onClose();
  }, [cancelActiveWorkers, onClose]);

  useEffect(() => {
    if (!isOpen) {
      cancelActiveWorkers();
      setIsProcessing(false);
      setProgressPercent(0);
      setProgressLabel("");
      return;
    }
    confirmCancelledRef.current = false;
    setScale(defaults.scale);
    setDenoiseStrength(defaults.denoiseStrength);
    setSharpenStrength(defaults.sharpenStrength);
    setSplitPercent(50);
    setSubmitError(null);
    setIsProcessing(false);
    setProgressPercent(0);
    setProgressLabel("");
  }, [isOpen, photo?.id, defaults, cancelActiveWorkers]);

  useEffect(() => () => cancelActiveWorkers(), [cancelActiveWorkers]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        handleCancel();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isOpen, handleCancel]);

  useEffect(() => {
    if (!isOpen) return;
    previewTaskRef.current?.cancel();
    previewTaskRef.current = null;

    let disposed = false;
    const task = runSuperResInWorker({
      srcRgba: sourceCrop.rgba,
      width: sourceCrop.width,
      height: sourceCrop.height,
      options: {
        scale, denoiseStrength, sharpenStrength,
        onnxModelPath: onnxInfo?.valid ? onnxInfo.fileName : null,
      },
    });
    previewTaskRef.current = task;

    task.promise
      .then((res) => {
        if (!disposed && previewTaskRef.current === task) {
          setEnhancedCrop(res);
          previewTaskRef.current = null;
        }
      })
      .catch((err) => {
        if (err instanceof SuperResCancelledError || disposed) return;
      });

    return () => {
      disposed = true;
      task.cancel();
      if (previewTaskRef.current === task) previewTaskRef.current = null;
    };
  }, [isOpen, sourceCrop, scale, denoiseStrength, sharpenStrength, onnxInfo]);

  const handleOnnxFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const buffer = await file.slice(0, ONNX_HEADER_SLICE_BYTES).arrayBuffer();
      const info = validateOnnxModelBuffer(buffer, file.name);
      setOnnxInfo({ ...info, byteLength: file.size });
    } catch {
      const msg = "Unable to read selected ONNX file.";
      setOnnxInfo({
        valid: false, fileName: file.name, byteLength: file.size,
        irVersion: null, producerName: null, producerVersion: null, domain: null, graphName: null,
        engineLabel: "Structure-Tensor IBP (Tiled)", notice: msg, error: msg,
      });
    }
  };

  const handleClearOnnx = () => {
    setOnnxInfo(null);
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  const handleConfirm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isProcessing || !photo) return;
    previewTaskRef.current?.cancel();
    previewTaskRef.current = null;
    confirmCancelledRef.current = false;
    setIsProcessing(true);
    setProgressPercent(0);
    setProgressLabel("Enhancing… 0%");
    setSubmitError(null);

    const options = clampSuperResolutionOptions({
      scale, denoiseStrength, sharpenStrength,
      onnxModelPath: onnxInfo?.valid ? onnxInfo.fileName : null,
    });

    try {
      const workSource = previewFullRef.current ?? sourceCrop;
      const task = runSuperResInWorker({
        srcRgba: workSource.rgba,
        width: workSource.width,
        height: workSource.height,
        options,
        onProgress: ({ percent }) => {
          if (confirmCancelledRef.current) return;
          const clamped = Math.min(100, Math.max(0, Math.round(percent)));
          setProgressPercent(clamped);
          setProgressLabel(`Enhancing… ${clamped}%`);
        },
      });
      confirmTaskRef.current = task;
      await task.promise;
      confirmTaskRef.current = null;
      if (confirmCancelledRef.current) return;
      setProgressPercent(100);
      setProgressLabel("Enhancing… 100%");
      await onConfirm(options, onnxInfo?.valid ? onnxInfo : null);
    } catch (err) {
      if (err instanceof SuperResCancelledError || confirmCancelledRef.current) return;
      setSubmitError(err instanceof Error ? err.message : "Super Resolution failed.");
    } finally {
      confirmTaskRef.current = null;
      if (!confirmCancelledRef.current) setIsProcessing(false);
    }
  };

  if (!isOpen || !photo) return null;

  const engineBadgeText = onnxInfo?.valid ? onnxInfo.engineLabel : "Structure-Tensor IBP (Tiled)";

  return (
    <div
      className="modal-backdrop super-res-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="super-res-modal-title"
      onClick={(e) => { if (e.target === e.currentTarget) handleCancel(); }}
    >
      <div className="modal-card super-res-modal-card" data-testid="super-res-modal">
        <div className="modal-header super-res-header">
          <div className="super-res-title-group">
            <h2 id="super-res-modal-title" className="modal-title">
              <Sparkles size={15} className="super-res-accent-icon" />
              <span>Enhance · Super Resolution</span>
            </h2>
            <span
              className={`super-res-engine-badge ${onnxInfo?.valid ? "is-onnx" : ""}`}
              data-testid="super-res-engine-badge"
            >
              <Cpu size={11} />
              <span>{engineBadgeText}</span>
            </span>
          </div>
          <button type="button" className="modal-close-btn" onClick={handleCancel} aria-label="Close Super Resolution modal">
            <X size={16} />
          </button>
        </div>

        <form onSubmit={(e) => void handleConfirm(e)}>
          <div className="modal-body super-res-body">
            <SuperResPreviewPane
              isOpen={isOpen}
              scale={scale}
              splitPercent={splitPercent}
              onSplitPercentChange={setSplitPercent}
              sourceCrop={sourceCrop}
              enhancedCrop={enhancedCrop}
              isProcessing={isProcessing}
            />

            <div className="super-res-controls-col">
              <SuperResDimensionsCard
                fileName={photo.fileName}
                width={photo.width}
                height={photo.height}
                scale={scale}
              />

              <div className="form-field">
                <span className="form-label">Scale Factor</span>
                <div className="super-res-scale-grid">
                  {([2, 4] as const).map((factor) => (
                    <button
                      key={factor} type="button" data-testid={`super-res-scale-${factor}x`}
                      aria-pressed={scale === factor} disabled={isProcessing}
                      className={`super-res-scale-btn ${scale === factor ? "is-active" : ""}`}
                      onClick={() => setScale(factor)}
                    >
                      <span className="super-res-scale-title">{factor}×</span>
                      <span className="super-res-scale-sub">{factor * factor}× Pixels</span>
                    </button>
                  ))}
                </div>
              </div>

              <StrengthSlider
                id="dk-slider-superres-denoise"
                label="Pre-Upscale Denoise"
                title="Clean high-ISO chroma/luma grain before upscaling — double-click to reset"
                valueTestId="slider-value-superres-denoise"
                sliderTestId="slider-superres-denoise"
                value={denoiseStrength}
                defaultValue={DEFAULT_SUPER_RES_OPTIONS.denoiseStrength}
                disabled={isProcessing}
                onChange={setDenoiseStrength}
              />

              <StrengthSlider
                id="dk-slider-superres-sharpen"
                label="Edge Detail"
                title="Structure-Tensor anisotropic halo-free detail synthesis — double-click to reset"
                valueTestId="slider-value-superres-sharpen"
                sliderTestId="slider-superres-sharpen"
                value={sharpenStrength}
                defaultValue={DEFAULT_SUPER_RES_OPTIONS.sharpenStrength}
                disabled={isProcessing}
                onChange={setSharpenStrength}
              />

              <div className="super-res-onnx-box">
                <div className="super-res-onnx-header">
                  <span className="form-label">Local AI ONNX Model (Optional)</span>
                  {onnxInfo && (
                    <button
                      type="button" className="super-res-onnx-clear" onClick={handleClearOnnx}
                      disabled={isProcessing} title="Unload ONNX model" aria-label="Unload ONNX model"
                    >
                      <Trash2 size={11} />
                      <span>Clear</span>
                    </button>
                  )}
                </div>
                <label className="super-res-onnx-dropzone">
                  <Upload size={13} />
                  <span className="truncate">
                    {onnxInfo ? onnxInfo.fileName : "Load Real-ESRGAN / SwinIR (.onnx)…"}
                  </span>
                  <input
                    ref={fileInputRef} type="file" accept=".onnx" data-testid="super-res-onnx-input"
                    className="super-res-onnx-file-input" disabled={isProcessing}
                    onChange={(e) => void handleOnnxFileChange(e)}
                  />
                </label>
                {onnxInfo && (
                  <div className={`super-res-onnx-status ${onnxInfo.valid ? "is-valid" : "is-error"}`}>
                    {onnxInfo.valid ? <CheckCircle2 size={12} /> : <AlertCircle size={12} />}
                    <span>
                      {onnxInfo.valid
                        ? `${onnxInfo.notice}${onnxInfo.producerName ? ` · ${onnxInfo.producerName}` : ""}`
                        : onnxInfo.error}
                    </span>
                  </div>
                )}
              </div>

              {isProcessing && (
                <div className="super-res-progress-box" style={PROGRESS_BOX_STYLE}>
                  <div style={PROGRESS_HEADER_STYLE}>
                    <span data-testid="super-res-progress-label" className="tabular-nums">
                      {progressLabel || `Enhancing… ${progressPercent}%`}
                    </span>
                  </div>
                  <div
                    role="progressbar" aria-label="Super Resolution progress"
                    aria-valuemin={0} aria-valuemax={100} aria-valuenow={progressPercent}
                    data-testid="super-res-progress-bar" style={PROGRESS_TRACK_STYLE}
                  >
                    <div
                      style={{
                        width: `${progressPercent}%`, height: "100%",
                        background: "var(--accent, #4c8bf5)", transition: "width 80ms ease-out",
                      }}
                    />
                  </div>
                </div>
              )}

              {submitError && (
                <div className="super-res-error-banner" role="alert">
                  <AlertCircle size={13} />
                  <span>{submitError}</span>
                </div>
              )}
            </div>
          </div>

          <div className="modal-footer super-res-footer">
            <button type="button" data-testid="btn-cancel-super-res" className="dk-btn dk-btn-ghost" onClick={handleCancel}>
              Cancel
            </button>
            <button type="submit" data-testid="btn-confirm-super-res" className="dk-btn dk-btn-primary super-res-confirm-btn" disabled={isProcessing}>
              {isProcessing ? (
                <>
                  <Loader2 size={14} className="super-res-spin" />
                  <span>Enhancing {scale}×…</span>
                </>
              ) : (
                <>
                  <Sparkles size={14} />
                  <span>Create Enhanced Photo</span>
                </>
              )}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
