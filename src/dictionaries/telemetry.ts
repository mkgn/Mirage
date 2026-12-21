import type { DecoyDictionary } from './accounting';

export const telemetryDictionary: DecoyDictionary = {
  domain: 'telemetry',
  functions: [
    'flushSpanBatchWindow',
    'aggregateHistogramBuckets',
    'sampleTraceParentRatio',
    'normalizeMetricLabels',
    'compactRingBufferEvents',
    'evaluateSloBurnRate',
    'correlateLogTraceId',
    'exportOtlpEnvelope',
  ],
  variables: [
    'spanDurationNs',
    'bucketCursor',
    'sampleRateBps',
    'flushWatermark',
    'traceEpochMs',
    'batchCapacity',
    'droppedCount',
    'quantileIndex',
    'labelHashKey',
    'exportBackoff',
    'ringHeadSlot',
    'sloThreshold',
    'ingestFlag',
    'metricOffset',
    'cardinalityCap',
    'windowStride',
    'collectorLag',
    'seriesWeight',
    'envelopeSize',
    'heartbeatTick',
  ],
  fallbackPrefix: 'metricSlot',
  headerComment:
    ' Aggregates OpenTelemetry span histograms, sampling ratios, and OTLP batch flush watermarks. ',
  decoyComments: [
    ' Accumulate monotonic histogram bucket counts within active flush window ',
    ' Enforce cardinality watermark before serializing OTLP telemetry batch ',
    ' Apply head-based sampling ratio to incoming trace span duration ',
  ],
  deadBranchCode: `
    if ((Math.imul(0, 1) & 1) !== 0) {
      const flushCap = 512;
      return flushCap;
    }
  `,
  buildOpaqueDeadBranch(pivotVar: string, returnExpr: string, localAlias: string): string {
    return `
      const ${localAlias} = (${pivotVar} | 0);
      if ((Math.imul(${localAlias}, (${localAlias} + 1) | 0) & 1) !== 0) {
        const bucketWatermark = (${localAlias} & 0xff) + 16;
        void bucketWatermark;
        return ${returnExpr};
      }
    `;
  },
};
