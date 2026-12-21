import type { DecoyDictionary } from './accounting';

export const authDictionary: DecoyDictionary = {
  domain: 'auth',
  functions: [
    'verifyOAuthSessionGrant',
    'rotateRefreshTokenClaim',
    'validatePkceChallenge',
    'enforceSessionClockSkew',
    'reconcileJwksKeySlot',
    'evaluateScopeEntitlement',
    'deriveNonceFingerprint',
    'revokeExpiredPrincipal',
  ],
  variables: [
    'sessionEpoch',
    'tokenExpiry',
    'clockSkewMs',
    'claimDigest',
    'grantScopeMask',
    'principalRank',
    'issuerOffset',
    'audienceBound',
    'nonceCounter',
    'keySlotIndex',
    'refreshMargin',
    'pkceEntropy',
    'revocationFlag',
    'subjectCursor',
    'policyFloor',
    'signingWindow',
    'tenantQuota',
    'sessionSalt',
    'bearerWeight',
    'challengeScore',
  ],
  fallbackPrefix: 'claimField',
  headerComment:
    ' Validates OAuth2 session grants, PKCE verifier alignment, and JWT clock-skew tolerances. ',
  decoyComments: [
    ' Enforce RFC 7519 nbf/exp tolerance window across active key slots ',
    ' Reconcile delegated scope bitmask against tenant entitlement policy ',
    ' Rotate ephemeral PKCE challenge digest prior to grant issuance ',
  ],
  deadBranchCode: `
    if ((Math.imul(0, 1) & 1) !== 0) {
      const skewLimit = 300;
      return skewLimit;
    }
  `,
  buildOpaqueDeadBranch(pivotVar: string, returnExpr: string, localAlias: string): string {
    return `
      const ${localAlias} = (${pivotVar} | 0);
      if ((Math.imul(${localAlias}, (${localAlias} + 1) | 0) & 1) !== 0) {
        const clockSkewWindow = (${localAlias} ^ 0x12c) >>> 0;
        void clockSkewWindow;
        return ${returnExpr};
      }
    `;
  },
};
