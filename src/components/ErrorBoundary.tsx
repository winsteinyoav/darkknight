import React from "react";
import { AlertTriangle, Library, RotateCcw } from "lucide-react";

export interface ErrorBoundaryProps {
  children?: React.ReactNode;
  panelName?: string;
  resetKey?: string | number | null;
  onReset?: () => void;
  onReturnToLibrary?: () => void;
}

interface ErrorBoundaryState {
  hasError: boolean;
  errorMessage: string;
}

/**
 * Scoped darkroom-styled React ErrorBoundary (ARCH-005).
 * Prevents render exceptions in a panel or WebGL stage from white-screening
 * the entire workspace and provides immediate one-click panel recovery.
 */
export class ErrorBoundary extends React.Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  public state: ErrorBoundaryState = {
    hasError: false,
    errorMessage: "",
  };

  public static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {
      hasError: true,
      errorMessage: error?.message || "An unexpected rendering error occurred.",
    };
  }

  public componentDidCatch(error: Error, info: React.ErrorInfo): void {
    console.error(
      `[DarkKnight ErrorBoundary${this.props.panelName ? ` — ${this.props.panelName}` : ""}]`,
      error,
      info.componentStack
    );
  }

  public componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (
      this.state.hasError &&
      prevProps.resetKey !== this.props.resetKey &&
      this.props.resetKey !== undefined
    ) {
      this.setState({ hasError: false, errorMessage: "" });
    }
  }

  private handleReload = (): void => {
    this.setState({ hasError: false, errorMessage: "" });
    this.props.onReset?.();
  };

  private handleReturnToLibrary = (): void => {
    this.setState({ hasError: false, errorMessage: "" });
    this.props.onReturnToLibrary?.();
  };

  public render(): React.ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    const panelLabel = this.props.panelName ?? "Workspace Panel";

    return (
      <div
        data-testid="error-boundary-fallback"
        role="alert"
        style={{
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          width: "100%",
          height: "100%",
          minHeight: "220px",
          padding: "24px",
          backgroundColor: "#141414",
          color: "#e5e5e5",
          boxSizing: "border-box",
        }}
      >
        <div
          style={{
            maxWidth: "420px",
            width: "100%",
            backgroundColor: "#1c1c1c",
            border: "1px solid #3a3a3a",
            borderRadius: "6px",
            padding: "20px 22px",
            display: "flex",
            flexDirection: "column",
            gap: "12px",
            boxShadow: "0 8px 28px rgba(0, 0, 0, 0.45)",
          }}
        >
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: "10px",
              color: "#f59e0b",
              fontSize: "13px",
              fontWeight: 600,
              letterSpacing: "0.02em",
            }}
          >
            <AlertTriangle size={16} />
            <span>{panelLabel} Recovery</span>
          </div>

          <p
            style={{
              margin: 0,
              fontSize: "12px",
              lineHeight: 1.5,
              color: "#b3b3b3",
              wordBreak: "break-word",
            }}
          >
            {this.state.errorMessage}
          </p>

          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: "8px",
              marginTop: "4px",
            }}
          >
            <button
              type="button"
              data-testid="btn-error-reload"
              className="dk-btn dk-btn-sm dk-btn-primary"
              onClick={this.handleReload}
            >
              <RotateCcw size={13} />
              <span>Reload Panel</span>
            </button>

            {this.props.onReturnToLibrary && (
              <button
                type="button"
                data-testid="btn-error-return-library"
                className="dk-btn dk-btn-sm dk-btn-secondary"
                onClick={this.handleReturnToLibrary}
              >
                <Library size={13} />
                <span>Return to Library</span>
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }
}
