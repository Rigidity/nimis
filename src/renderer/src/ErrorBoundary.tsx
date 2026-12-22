import { Component, type ReactNode } from "react";
import { Button } from "@/components/ui/button";

/** Shows a render crash with a way back, instead of leaving the window blank. */
export class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="page-card mx-auto my-14 flex max-w-3xl flex-col items-start gap-3 p-6">
        <h2 className="text-lg font-semibold">Something went wrong</h2>
        <pre className="w-full font-mono text-xs whitespace-pre-wrap text-destructive">{this.state.error.stack ?? this.state.error.message}</pre>
        <Button onClick={() => location.reload()}>Reload</Button>
      </div>
    );
  }
}
