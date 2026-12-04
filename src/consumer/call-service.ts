import { isDeepStrictEqual } from 'node:util';
import type {
  CapabilityIdV1,
  PackageIdV1,
  PackageVersionV1,
  SessionNameV1,
  Sha256DigestV1,
} from '../public/contracts/common';
import type { ConsumerApprovalScopeV1 } from './contracts/tool-contracts';
import type { JsonValueV1 } from '../public/contracts/json';
import {
  calculateAuthenticationContractDigest,
  type PublicAuthenticationContractV1,
} from '../public/contracts/authentication';
import { PublicCallerV1, type PublicCallOptionsV1, type PublicCallResultV1 } from './call';
import { getConsumerOriginScheduler } from './execution/shared-scheduler';
import { InstalledPackageResolverV1, type InstalledCapabilityV1 } from './installed-package';
import type { ConsumerLoginServiceV1 } from './login-service';
import { SessionStoreError, SessionStoreV1 } from './sessions/store';
import { PackageStoreV1 } from './store/package-store';

export interface CallInstalledCapabilityOptionsV1 extends Omit<
  PublicCallOptionsV1,
  'browser_storage_state'
> {
  session_name?: SessionNameV1 | string;
  approval_scope?: ConsumerApprovalScopeV1;
}

export interface CallInstalledCapabilityInputV1 {
  package_id: PackageIdV1 | string;
  capability: CapabilityIdV1 | string;
  input: JsonValueV1;
  options?: CallInstalledCapabilityOptionsV1;
}

export interface CallInstalledCapabilityResultV1 {
  package_id: PackageIdV1;
  version: PackageVersionV1;
  package_digest: Sha256DigestV1;
  capability: CapabilityIdV1;
  result: PublicCallResultV1;
}

/** Executes one capability from the immutable artifact selected by installed.json. */
export class ConsumerCallServiceV1 {
  private readonly resolver: InstalledPackageResolverV1;
  private readonly scheduler: ReturnType<typeof getConsumerOriginScheduler>;
  private readonly sessions: SessionStoreV1;
  private readonly activeStateActions = new Map<string, Promise<void>>();

  constructor(
    store: PackageStoreV1,
    runtimeVersion: PackageVersionV1 | string,
    private readonly caller = new PublicCallerV1(),
    /** Establishes a consent realm's session on demand; without it a call to
     *  such a capability runs cookie-less unless a session is named. */
    private readonly logins: ConsumerLoginServiceV1 | null = null,
  ) {
    this.resolver = new InstalledPackageResolverV1(store, runtimeVersion);
    this.scheduler = getConsumerOriginScheduler(store.paths.home);
    this.sessions = new SessionStoreV1(store.paths.home);
  }

  async call(input: CallInstalledCapabilityInputV1): Promise<CallInstalledCapabilityResultV1> {
    return this.invoke(input, 'read');
  }

  async callAction(
    input: CallInstalledCapabilityInputV1,
  ): Promise<CallInstalledCapabilityResultV1> {
    return this.invoke(input, 'write');
  }

  private async invoke(
    input: CallInstalledCapabilityInputV1,
    effect: 'read' | 'write',
  ): Promise<CallInstalledCapabilityResultV1> {
    const resolved = this.resolver.resolveCapability(input.package_id, input.capability);
    const result: PublicCallResultV1 =
      resolved.capability.effect === effect
        ? await this.callInAccountOrder(resolved, input.input, input.options ?? {})
        : { kind: 'failure', code: 'wrong_capability_effect', attempts: 0 };
    return {
      package_id: resolved.installed.package_id,
      version: resolved.installed.version,
      package_digest: resolved.installed.package_digest,
      capability: resolved.capability_id,
      result,
    };
  }

  private async callInAccountOrder(
    resolved: InstalledCapabilityV1,
    input: JsonValueV1,
    options: CallInstalledCapabilityOptionsV1,
  ): Promise<PublicCallResultV1> {
    const { control, authentication, call_timeouts } = resolved.capability;
    if (!control || authentication.mode !== 'required' || options.session_name === undefined) {
      return await this.callResolvedCapability(resolved, input, options);
    }
    const timeout = options.timeout_ms ?? call_timeouts.total_timeout_ms;
    if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > call_timeouts.total_timeout_ms) {
      return { kind: 'failure', code: 'invalid_timeout', attempts: 0 };
    }
    // Shared by the daemon serving this home. Acquire a place in arrival order before reading
    // the session, so a queued action observes the current session and all earlier changes.
    const key = JSON.stringify([
      resolved.installed.package_id,
      authentication.authentication_contract_id,
      options.session_name,
    ]);
    const deadline = Date.now() + timeout;
    const previous = this.activeStateActions.get(key) ?? Promise.resolve();
    const result = previous.then(async (): Promise<PublicCallResultV1> => {
      const remaining = deadline - Date.now();
      if (remaining < 1) return { kind: 'failure', code: 'request_timeout', attempts: 0 };
      if (options.signal?.aborted) return { kind: 'failure', code: 'cancelled', attempts: 0 };
      return await this.callResolvedCapability(resolved, input, {
        ...options,
        timeout_ms: remaining,
      });
    });
    const finished = result.then(
      () => {},
      () => {},
    );
    this.activeStateActions.set(key, finished);
    try {
      return await result;
    } finally {
      if (this.activeStateActions.get(key) === finished) this.activeStateActions.delete(key);
    }
  }

  private async callResolvedCapability(
    resolved: ReturnType<InstalledPackageResolverV1['resolveCapability']>,
    input: JsonValueV1,
    options: CallInstalledCapabilityOptionsV1,
  ): Promise<PublicCallResultV1> {
    const { session_name: namedSession, approval_scope: scope, ...callOptions } = options;
    const authentication = resolved.capability.authentication;
    if (
      scope &&
      (resolved.installed.package_digest !== scope.package_digest ||
        authentication.mode !== 'required' ||
        namedSession === undefined)
    ) {
      return { kind: 'failure', code: 'approval_scope_changed', attempts: 0 };
    }
    const action = resolved.capability.effect === 'write';
    if (action && (authentication.mode !== 'required' || namedSession === undefined)) {
      return { kind: 'failure', code: 'session_required', attempts: 0 };
    }
    const control = resolved.capability.control;
    const timeout = options.timeout_ms ?? resolved.capability.call_timeouts.total_timeout_ms;
    const deadline = Date.now() + timeout;
    if (authentication.mode === 'none') {
      if (namedSession !== undefined) {
        return { kind: 'failure', code: 'session_invalid', attempts: 0 };
      }
      return await this.caller.call(resolved.capability, input, {
        ...callOptions,
        scheduler: this.scheduler,
      });
    }
    const contractId = authentication.authentication_contract_id;
    const authenticationContract = resolved.package.authentication_contracts[contractId];
    // A consent realm needs nothing from the user, so a call that names no
    // session runs under the realm's own session, established on first use.
    const implicit =
      namedSession === undefined &&
      authenticationContract !== undefined &&
      authenticationContract.grant !== null &&
      this.logins !== null;
    const sessionName = implicit ? contractId : namedSession;
    if (sessionName === undefined) {
      if (authentication.mode === 'required') {
        return { kind: 'failure', code: 'session_required', attempts: 0 };
      }
      return await this.caller.call(resolved.capability, input, {
        ...callOptions,
        scheduler: this.scheduler,
      });
    }
    if (
      authenticationContract === undefined ||
      (action && authenticationContract.kind !== 'login')
    ) {
      return { kind: 'failure', code: 'session_invalid', attempts: 0 };
    }
    const realm = {
      package_id: resolved.installed.package_id,
      authentication_contract_id: contractId,
      session_name: sessionName,
    };
    let session = this.readSession(realm, authenticationContract, scope);
    if (implicit && session.kind === 'failure') {
      const established = await this.establish(realm);
      if (established !== null) return established;
      session = this.readSession(realm, authenticationContract, scope);
    }
    if (session.kind === 'failure') return session;
    const checkCapability = resolved.package.capabilities[authenticationContract.check.capability];
    if (checkCapability === undefined || checkCapability.effect !== 'read') {
      return { kind: 'failure', code: 'session_invalid', attempts: 0 };
    }
    const check = await this.caller.call(checkCapability, authenticationContract.check.input, {
      ...callOptions,
      ...(control
        ? { timeout_ms: Math.min(timeout, checkCapability.call_timeouts.total_timeout_ms) }
        : {}),
      scheduler: this.scheduler,
      browser_storage_state: session.state,
    });
    if (check.kind === 'failure') return check;
    if (
      check.kind !== 'outcome' ||
      check.outcome_class !== 'success' ||
      !authenticationContract.check.authenticated_outcome_ids.includes(check.outcome_id)
    ) {
      return {
        kind: 'failure',
        code: 'session_invalid',
        attempts: check.attempts,
        ...(check.kind === 'outcome' && check.outcome_class === 'authentication_required'
          ? { session_check: 'authentication_required' as const }
          : {}),
      };
    }
    // A successful check can itself be the requested read. Reuse only within
    // this call, after validating the named session and its allowed outcome.
    if (
      !action &&
      resolved.capability_id === authenticationContract.check.capability &&
      isDeepStrictEqual(input, authenticationContract.check.input)
    ) {
      return check;
    }
    const authenticatedOptions = {
      ...callOptions,
      scheduler: this.scheduler,
      browser_storage_state: session.state,
    };
    if (!action) return await this.caller.call(resolved.capability, input, authenticatedOptions);
    if (!control)
      return await this.caller.callAction(resolved.capability, input, authenticatedOptions);
    const remaining = deadline - Date.now();
    if (remaining < 1) return { kind: 'failure', code: 'request_timeout', attempts: 0 };
    return await this.caller.callAction(
      resolved.capability,
      input,
      { ...authenticatedOptions, timeout_ms: remaining },
      resolved.package.capabilities[control.capability],
    );
  }

  private readSession(
    realm: { package_id: PackageIdV1; authentication_contract_id: string; session_name: string },
    contract: PublicAuthenticationContractV1,
    scope?: ConsumerApprovalScopeV1,
  ): { kind: 'session'; state: JsonValueV1 } | Extract<PublicCallResultV1, { kind: 'failure' }> {
    let localSession;
    try {
      localSession = this.sessions.read(realm);
    } catch (error) {
      if (error instanceof SessionStoreError) {
        return {
          kind: 'failure',
          code: error.code === 'session_not_found' ? 'session_required' : 'session_invalid',
          attempts: 0,
        };
      }
      throw error;
    }
    if (scope && localSession.pointer.state_digest !== scope.state_digest) {
      return { kind: 'failure', code: 'approval_scope_changed', attempts: 0 };
    }
    if (
      localSession.pointer.authentication_contract_digest !==
      calculateAuthenticationContractDigest(contract)
    ) {
      return { kind: 'failure', code: 'session_invalid', attempts: 0 };
    }
    return { kind: 'session', state: localSession.state };
  }

  /** Runs the realm's consent grant and stores its session; null on success,
   *  otherwise the failure the call reports in its place. */
  private async establish(realm: {
    package_id: PackageIdV1;
    authentication_contract_id: string;
    session_name: string;
  }): Promise<Extract<PublicCallResultV1, { kind: 'failure' }> | null> {
    if (this.logins === null) return { kind: 'failure', code: 'session_required', attempts: 0 };
    const opened = await this.logins.open(realm);
    if (opened.kind === 'login_completed') return null;
    const detail = opened.kind === 'login_unavailable' ? `: ${opened.reason}` : '';
    return {
      kind: 'failure',
      code: opened.kind === 'login_check_failed' ? 'session_invalid' : 'session_required',
      attempts: 0,
      reason: `consent session could not be established (${opened.kind})${detail}`,
    };
  }
}
