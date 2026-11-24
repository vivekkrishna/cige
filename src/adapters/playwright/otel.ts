/**
 * The OpenTelemetry reporter for Playwright Test: one span for the run and
 * one per test attempt, with the OpenTelemetry `test.*` attributes. Name it
 * in `playwright.config.ts`, beside any other reporter:
 *
 * ```ts
 * reporter: [['list'], ['e2e-cige/playwright/otel']],
 * ```
 *
 * It works on any Playwright test, CIGE or not. What a test verifies is read
 * from its `intent` annotation, never computed: a test declares it
 * (`test('…', { annotation: { type: 'intent', description: 'checkout.coupon.apply-guest' } }, …)`),
 * `cigeTest` declares the case id, and a test that declares none gets no
 * `test.case.intent.id`. So a renamed, moved, or repaired test keeps one
 * intent id, and its history with it.
 *
 * With no `exporter`, spans go over OTLP/HTTP, configured by the usual
 * `OTEL_EXPORTER_OTLP_*` variables. Needs `@opentelemetry/api`,
 * `@opentelemetry/sdk-trace`, and `@opentelemetry/resources`, and
 * `@opentelemetry/exporter-trace-otlp-http` for the default exporter.
 */

import { context, SpanStatusCode, trace, type Attributes, type Span, type Tracer } from '@opentelemetry/api';
import { defaultResource, resourceFromAttributes } from '@opentelemetry/resources';
import { BatchSpanProcessor, TracerProvider, type ReadableSpan, type SpanExporter } from '@opentelemetry/sdk-trace';
import type { FullConfig, FullResult, Reporter, Suite, TestCase, TestResult } from '@playwright/test/reporter';

import { INTENT_ANNOTATION } from '../../core/tags.ts';
import { plainMessage } from './errors.ts';

/**
 * The attribute keys, from the OpenTelemetry semantic conventions' `test`
 * registry (https://opentelemetry.io/docs/specs/semconv/registry/attributes/test/).
 * `test.case.intent.id` is proposed in
 * https://github.com/open-telemetry/semantic-conventions/issues/4362.
 */
export const TEST_ATTRIBUTES = {
  suiteName: 'test.suite.name',
  suiteRunStatus: 'test.suite.run.status',
  caseName: 'test.case.name',
  caseResultStatus: 'test.case.result.status',
  caseIntentId: 'test.case.intent.id',
} as const;

export interface CigeOtelReporterOptions {
  /** The annotation type that holds a test's intent id. Default `intent`. */
  readonly annotation?: string;
  /** Where spans go. Default OTLP/HTTP (`@opentelemetry/exporter-trace-otlp-http`). */
  readonly exporter?: SpanExporter;
  /** `service.name` on the spans. Default `OTEL_SERVICE_NAME`, else `playwright`. */
  readonly serviceName?: string;
  /** `test.suite.name` on the run span. Default `playwright`. */
  readonly suiteName?: string;
}

/** The intent id a test declares: the first annotation of that type with a value, static ones first. */
export function intentIdOf(test: TestCase, result: TestResult | undefined, type: string = INTENT_ANNOTATION): string | undefined {
  const annotations = [...test.annotations, ...(result?.annotations ?? [])];
  return annotations.find((entry) => entry.type === type && entry.description !== undefined && entry.description !== '')?.description;
}

/** `test.case.name`: the spec file, its `describe` titles, and the test's title. */
export function caseNameOf(test: TestCase): string {
  // titlePath() is [root, project, file, ...describes, title].
  return test.titlePath().slice(2).filter((part) => part !== '').join(' > ');
}

/** `test.case.result.status`: what the attempt did. A skipped or interrupted attempt has no result. */
export function resultStatusOf(result: TestResult): 'pass' | 'fail' | undefined {
  if (result.status === 'passed') return 'pass';
  if (result.status === 'failed' || result.status === 'timedOut') return 'fail';
  return undefined;
}

/** `test.suite.run.status`: how the whole run ended. */
export function runStatusOf(result: FullResult): 'success' | 'failure' | 'timed_out' | 'aborted' {
  if (result.status === 'passed') return 'success';
  if (result.status === 'timedout') return 'timed_out';
  if (result.status === 'interrupted') return 'aborted';
  return 'failure';
}

/** An exporter that loads the OTLP one on first use, so a project that passes its own never needs it. */
class OtlpOnDemand implements SpanExporter {
  #exporter: Promise<SpanExporter> | undefined;

  #load(): Promise<SpanExporter> {
    this.#exporter ??= import('@opentelemetry/exporter-trace-otlp-http').then(({ OTLPTraceExporter }) => new OTLPTraceExporter());
    return this.#exporter;
  }

  export(spans: ReadableSpan[], done: Parameters<SpanExporter['export']>[1]): void {
    this.#load().then(
      (exporter) => exporter.export(spans, done),
      (error: unknown) => done({ code: 1, error: error instanceof Error ? error : new Error(String(error)) }),
    );
  }

  async shutdown(): Promise<void> {
    if (this.#exporter !== undefined) await (await this.#exporter).shutdown();
  }

  async forceFlush(): Promise<void> {
    await (await this.#exporter)?.forceFlush?.();
  }
}

/**
 * The OpenTelemetry reporter. A test's span is the child of the run's, and
 * spans one attempt: a retried test has one span per attempt, with the same
 * `test.case.intent.id`.
 */
export default class CigeOtelReporter implements Reporter {
  readonly #annotation: string;
  readonly #suiteName: string | undefined;
  readonly #provider: TracerProvider;
  readonly #tracer: Tracer;
  #run: Span | undefined;

  constructor(options: CigeOtelReporterOptions = {}) {
    this.#annotation = options.annotation ?? INTENT_ANNOTATION;
    this.#suiteName = options.suiteName;
    const serviceName = options.serviceName ?? process.env.OTEL_SERVICE_NAME ?? 'playwright';
    this.#provider = new TracerProvider({
      resource: defaultResource().merge(resourceFromAttributes({ 'service.name': serviceName })),
      spanProcessors: [new BatchSpanProcessor({ exporter: options.exporter ?? new OtlpOnDemand() })],
    });
    this.#tracer = this.#provider.getTracer('e2e-cige/playwright/otel');
  }

  printsToStdio(): boolean {
    return false;
  }

  onBegin(_config: FullConfig, _suite: Suite): void {
    const suiteName = this.#suiteName ?? 'playwright';
    this.#run = this.#tracer.startSpan(`test suite ${suiteName}`, { attributes: { [TEST_ATTRIBUTES.suiteName]: suiteName } });
  }

  onTestEnd(test: TestCase, result: TestResult): void {
    const name = caseNameOf(test);
    const attributes: Attributes = { [TEST_ATTRIBUTES.caseName]: name };
    const status = resultStatusOf(result);
    if (status !== undefined) attributes[TEST_ATTRIBUTES.caseResultStatus] = status;
    const intentId = intentIdOf(test, result, this.#annotation);
    if (intentId !== undefined) attributes[TEST_ATTRIBUTES.caseIntentId] = intentId;
    const parent = this.#run === undefined ? context.active() : trace.setSpan(context.active(), this.#run);
    const start = result.startTime.getTime();
    const span = this.#tracer.startSpan(name, { startTime: start, attributes }, parent);
    if (status === 'fail') span.setStatus({ code: SpanStatusCode.ERROR, message: plainMessage(result.errors[0]?.message ?? result.error?.message ?? '') });
    span.end(start + result.duration);
  }

  async onEnd(result: FullResult): Promise<void> {
    if (this.#run !== undefined) {
      const status = runStatusOf(result);
      this.#run.setAttribute(TEST_ATTRIBUTES.suiteRunStatus, status);
      if (status !== 'success') this.#run.setStatus({ code: SpanStatusCode.ERROR });
      this.#run.end();
    }
    await this.#provider.shutdown();
  }
}
