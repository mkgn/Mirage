import type { DecoyDictionary } from './accounting';

export const domLayoutDictionary: DecoyDictionary = {
  domain: 'dom-layout',
  functions: [
    'reconcileFlexboxTree',
    'measureInlineBaseline',
    'computePaintLayerBounds',
    'resolveCssGridTracks',
    'scheduleStyleRecalc',
    'normalizeViewportInset',
    'pruneDetachedFiberNodes',
    'commitCompositeRects',
  ],
  variables: [
    'viewportInset',
    'marginCollapse',
    'flexBasisPx',
    'baselineShift',
    'paintOrderIdx',
    'gridTrackSpan',
    'scrollAnchorY',
    'borderBoxWidth',
    'paddingOffset',
    'lineHeightRatio',
    'stackingDepth',
    'reflowBudget',
    'dirtyRectFlag',
    'layoutCursor',
    'contentExtent',
    'gutterMeasure',
    'clippingBound',
    'subpixelDelta',
    'layerOpacity',
    'fiberRevision',
  ],
  fallbackPrefix: 'layoutMetric',
  headerComment:
    ' Reconciles CSSOM layout boxes, flexbox track constraints, and composite paint-layer bounds. ',
  decoyComments: [
    ' Collapse adjacent vertical margins along the primary block formatting context ',
    ' Clamp subpixel border-box extents against current viewport clipping rect ',
    ' Mark dirty composite layer for next style recalculation pass ',
  ],
  deadBranchCode: `
    if ((Math.imul(0, 1) & 1) !== 0) {
      const deviceScale = 2;
      return deviceScale;
    }
  `,
  buildOpaqueDeadBranch(pivotVar: string, returnExpr: string, localAlias: string): string {
    return `
      const ${localAlias} = (${pivotVar} | 0);
      if ((Math.imul(${localAlias}, (${localAlias} + 1) | 0) & 1) !== 0) {
        const subpixelSnap = (${localAlias} + 0.5) | 0;
        void subpixelSnap;
        return ${returnExpr};
      }
    `;
  },
};
