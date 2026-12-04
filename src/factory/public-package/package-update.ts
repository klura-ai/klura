import { isDeepStrictEqual } from 'node:util';
import {
  comparePackageVersions,
  parseCapabilityId,
  parsePackageVersion,
  PublicContractError,
  type StableContractIdV1,
} from '../../public/contracts/common';
import {
  compilePublicPackageSource,
  type PublicExecutionStrategySourceV1,
  type PublicPackageSourceV1,
  type PublicReadCapabilitySourceV1,
} from './compiler';

/** The executable and caller arguments that used the reviewed browser rules. */
export function sameBrowserProgram(
  previous: PublicExecutionStrategySourceV1,
  candidate: PublicExecutionStrategySourceV1,
): boolean {
  return (
    previous.kind === 'browser_page_script' &&
    candidate.kind === previous.kind &&
    previous.program.source === candidate.program.source &&
    isDeepStrictEqual(previous.program.arguments, candidate.program.arguments) &&
    isDeepStrictEqual(previous.url, candidate.url)
  );
}

function keepsReviewedBrowserRules(
  previous: PublicReadCapabilitySourceV1,
  candidate: PublicReadCapabilitySourceV1,
): boolean {
  for (const old of previous.strategies) {
    if (old.kind !== 'browser_page_script') continue;
    const next = candidate.strategies.find((strategy) => sameBrowserProgram(old, strategy));
    if (!next || next.kind !== 'browser_page_script') continue;
    const oldRules = previous.browser_resources?.egress_rules ?? [];
    const newRules = candidate.browser_resources?.egress_rules ?? [];
    if (
      !oldRules.every((rule) =>
        newRules.some((replacement) => isDeepStrictEqual(rule, replacement)),
      )
    )
      return false;
    if (
      !old.program.expect.egress_rule_ids.every((id) =>
        next.program.expect.egress_rule_ids.includes(id),
      )
    )
      return false;
  }
  return true;
}

interface PackageUpdateOptions {
  version: string;
  replace: ReadonlySet<string>;
  /** A deliberate policy edit to this exact function, independent of replacing its script. */
  reviewedBrowserPolicyChanges?: ReadonlySet<string>;
}

/**
 * Build the next complete source from a reviewed delta. Unnamed capabilities
 * come verbatim from the installed source even if the local skills or their
 * examples have changed. The result is checked before a caller stages files.
 */
export function mergeReviewedPackageUpdate(
  previous: PublicPackageSourceV1,
  delta: PublicPackageSourceV1,
  options: PackageUpdateOptions,
): PublicPackageSourceV1 {
  const fail = (message: string): never => {
    throw new PublicContractError('package_update', message);
  };
  if (previous.package.package_id !== delta.package.package_id) fail('source package IDs differ');
  const names = Object.keys(delta.package.capabilities);
  if (names.length === 0) fail('the update contains no capabilities');
  const version = parsePackageVersion(options.version, 'package_update.version');
  if (comparePackageVersions(version, previous.package.version) <= 0) {
    fail('the updated source needs a version newer than the installed package');
  }
  for (const name of options.replace) {
    if (!Object.hasOwn(previous.package.capabilities, name) || !names.includes(name)) {
      fail('missing replacement for ' + name);
    }
  }
  for (const name of options.reviewedBrowserPolicyChanges ?? []) {
    if (!options.replace.has(name))
      fail('a browser policy change must name a replacement: ' + name);
  }
  const capabilities = { ...previous.package.capabilities };
  for (const [name, candidate] of Object.entries(delta.package.capabilities)) {
    const id = parseCapabilityId(name, 'package_update.capabilities');
    const old = capabilities[id];
    if (old && !options.replace.has(id)) fail('replacement was not requested for ' + id);
    if (
      old &&
      !options.reviewedBrowserPolicyChanges?.has(id) &&
      !keepsReviewedBrowserRules(old, candidate)
    ) {
      fail('update removes or changes reviewed browser rules for the same program: ' + id);
    }
    capabilities[id] = candidate;
  }
  const contracts = { ...previous.package.authentication_contracts };
  for (const [name, contract] of Object.entries(delta.package.authentication_contracts)) {
    const id = name as StableContractIdV1;
    if (Object.hasOwn(contracts, id) && !isDeepStrictEqual(contracts[id], contract)) {
      fail('update changes an existing authentication contract: ' + id);
    }
    contracts[id] = contract;
  }
  const next: PublicPackageSourceV1 = {
    ...previous,
    package: {
      ...previous.package,
      version,
      authentication_contracts: contracts,
      capabilities,
    },
  };
  compilePublicPackageSource(next);
  return next;
}
