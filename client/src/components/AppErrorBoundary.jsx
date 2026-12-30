import { Component } from 'react';

export default class AppErrorBoundary extends Component {
  state = { hasError: false };

  static getDerivedStateFromError() {
    return { hasError: true };
  }

  componentDidCatch(error, errorInfo) {
    console.error('Unhandled application render error:', error, errorInfo.componentStack);
  }

  render() {
    if (this.state.hasError) {
      return (
        <main className="flex min-h-screen items-center justify-center bg-[#F7F6FB] p-6">
          <section
            role="alert"
            className="w-full max-w-lg rounded-3xl border border-[#F3D2D6] bg-white p-8 text-center shadow-sm"
          >
            <h1 className="text-xl font-bold text-[#2B2E45]">
              The workspace hit an unexpected error
            </h1>
            <p className="mt-2 text-sm text-[#767A96]">
              Your session data has not been changed. Reload the page to try again.
            </p>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="mt-5 cursor-pointer rounded-full bg-[#3A3E59] px-5 py-2.5 text-sm font-semibold text-white hover:bg-[#4B5072]"
            >
              Reload workspace
            </button>
          </section>
        </main>
      );
    }

    return this.props.children;
  }
}
