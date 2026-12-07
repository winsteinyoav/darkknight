import React from "react";
import { CheckCircle2, Info, AlertCircle, X } from "lucide-react";
import { useUi } from "../store/useDarkKnightStore";

export const Toast: React.FC = () => {
  const { toast, dismissToast } = useUi();
  if (!toast) return null;

  const Icon =
    toast.type === "success"
      ? CheckCircle2
      : toast.type === "error"
        ? AlertCircle
        : Info;

  return (
    <div className="dk-toast-container">
      <div
        className={`dk-toast dk-toast-${toast.type}`}
        data-testid={toast.isExport ? "export-toast" : "status-toast"}
        role="status"
        aria-live="polite"
        onClick={dismissToast}
        title="Click to dismiss"
      >
        <Icon size={16} className="dk-toast-icon" />
        <div className="dk-toast-body">
          <div className="dk-toast-title">{toast.message}</div>
          {toast.detail && <div className="dk-toast-detail">{toast.detail}</div>}
        </div>
        <button
          type="button"
          className="dk-toast-close"
          onClick={(e) => {
            e.stopPropagation();
            dismissToast();
          }}
          aria-label="Dismiss notification"
        >
          <X size={14} />
        </button>
      </div>
    </div>
  );
};
