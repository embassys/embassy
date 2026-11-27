import { Component, type ReactNode } from "react";
import { recordBrowserError } from "../diagnostics";
import { Notice } from "./bits";
import { SeaPage } from "./SeaPage";

/** Keep the report UI mounted when a page fails during rendering. */
export class AppErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  override state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) { return { error }; }
  override componentDidCatch(error: Error) { recordBrowserError(error); }
  override render() {
    if (!this.state.error) return this.props.children;
    return <SeaPage>
      <h1 className="gate-h">This page didn’t load</h1>
      <Notice tone="error">{this.state.error.message}</Notice>
      <button type="button" className="b" onClick={() => location.reload()}>Try again</button>
    </SeaPage>;
  }
}
