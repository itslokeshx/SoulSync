import React from "react";
import { analytics } from "../services/analytics";

interface ErrorBoundaryProps {
  children: React.ReactNode;
  scope?: string;
  resetKey?: string | number;
}

interface ErrorBoundaryState {
  hasError: boolean;
  errorMessage: string;
}

export class ErrorBoundary extends React.Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = {
    hasError: false,
    errorMessage: "",
  };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {
      hasError: true,
      errorMessage: error?.message || "Something went wrong",
    };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    console.error(`[ErrorBoundary:${this.props.scope || "root"}]`, error, info);
    try {
      analytics.logError(
        `${this.props.scope || "root"}: ${error?.message || "Render error"}`,
        this.props.scope === "root",
      );
    } catch {
      // Analytics reporting is non-critical
    }
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false, errorMessage: "" });
    }
  }

  private handleRetry = (): void => {
    this.setState({ hasError: false, errorMessage: "" });
  };

  render(): React.ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    const isRoot = !this.props.scope || this.props.scope === "root";

    return (
      <div
        className={`flex flex-col items-center justify-center p-6 text-center text-white ${
          isRoot ? "min-h-screen bg-[#060606]" : "min-h-[60vh]"
        }`}
      >
        <div className="max-w-sm rounded-2xl border border-white/10 bg-[#121212] p-6 shadow-xl">
          <h2 className="text-lg font-bold text-white">Something went wrong</h2>
          <p className="mt-2 text-xs text-white/55 break-words">
            {this.state.errorMessage || "An unexpected error occurred."}
          </p>
          <div className="mt-5 flex items-center justify-center gap-2.5">
            <button
              type="button"
              onClick={this.handleRetry}
              className="rounded-xl bg-[#1db954] px-4 py-2 text-xs font-bold text-black transition hover:opacity-90"
            >
              Try Again
            </button>
            {isRoot && (
              <button
                type="button"
                onClick={() => window.location.reload()}
                className="rounded-xl border border-white/10 bg-white/5 px-4 py-2 text-xs font-semibold text-white/80 transition hover:bg-white/10"
              >
                Reload App
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }
}
