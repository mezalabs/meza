import {
  Component,
  type ComponentPropsWithRef,
  type ComponentType,
  lazy,
  type ReactNode,
} from 'react';

// biome-ignore lint/suspicious/noExplicitAny: as React.lazy, any props
type AnyComponent = ComponentType<any>;

/** What every place showing one lazy component shares, so it loads once. */
interface Source {
  load: () => Promise<{ default: AnyComponent }>;
  current: AnyComponent;
}

/** What `renderFailed` gets: spread it on LoadFailed. */
interface Failure {
  retry: () => void;
  /** It failed after a retry too. */
  retried: boolean;
}

class RetryBoundary extends Component<
  {
    source: Source;
    renderFailed: (failure: Failure) => ReactNode;
    children: (Loaded: AnyComponent) => ReactNode;
  },
  { Loaded: AnyComponent; failed: boolean; retried: boolean }
> {
  state = { Loaded: this.props.source.current, failed: false, retried: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: unknown) {
    console.error('[lazy] component failed:', error);
    const { source } = this.props;
    // The first to notice replaces it: others may have failed with it.
    if (source.current === this.state.Loaded)
      source.current = lazy(source.load);
  }

  retry = () =>
    this.setState({
      Loaded: this.props.source.current,
      failed: false,
      retried: true,
    });

  render() {
    return this.state.failed
      ? this.props.renderFailed({
          retry: this.retry,
          retried: this.state.retried,
        })
      : this.props.children(this.state.Loaded);
  }
}

/**
 * React.lazy for a component whose code may fail to download (offline, a
 * network change). React.lazy alone throws that failure, which without an
 * error boundary blanks the whole app, and remembers it for good. This shows
 * `renderFailed` in the component's place instead, and `retry` downloads
 * again, as does showing the component anew. A crash while the component
 * renders is caught the same way.
 *
 * Needs a <Suspense> around it, and to be called at module level, as
 * React.lazy does.
 */
export function lazyWithRetry<T extends AnyComponent>(
  load: () => Promise<{ default: T }>,
  renderFailed: (
    failure: Failure,
    props: ComponentPropsWithRef<T>,
  ) => ReactNode,
) {
  const source: Source = { load, current: lazy(load) };
  // biome-ignore lint/correctness/noComponentHookFactories: called at module level, like React.lazy
  return function LazyWithRetry(props: ComponentPropsWithRef<T>) {
    return (
      <RetryBoundary
        source={source}
        renderFailed={(failure) => renderFailed(failure, props)}
      >
        {(Loaded) => <Loaded {...props} />}
      </RetryBoundary>
    );
  };
}

/**
 * "`what` didn't load", with a retry. Once that has failed too it offers a
 * reload as well: some browsers (Safari, older Chrome and Firefox) remember a
 * failed download until then, and after a deploy the old file may be gone.
 */
export function LoadFailed({
  what,
  retry,
  retried,
  buttonClassName,
}: Failure & { what: string; buttonClassName: string }) {
  return (
    <span role="alert">
      {what} didn’t load.{' '}
      <button type="button" onClick={retry} className={buttonClassName}>
        Try again
      </button>
      {retried && (
        <>
          {' or '}
          <button
            type="button"
            onClick={() => window.location.reload()}
            className={buttonClassName}
          >
            reload the app
          </button>
        </>
      )}
    </span>
  );
}
