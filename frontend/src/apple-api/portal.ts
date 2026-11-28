/**
 * Apple Developer portal client: teams, devices, certificates, App IDs,
 * app groups and provisioning profiles.
 *
 * Independent implementation for the browser-extension runtime. Endpoints,
 * plist/JSON:API request formats and response field names follow the
 * reference implementation; no reference code text is reused.
 */
import type {
  AnisetteData,
  AppleAPISession,
  AppleFetcher,
  AppGroup,
  AppID,
  Certificate,
  Device,
  ProvisioningProfile,
  Team,
  TeamType,
  TwoFactorContext,
} from './types';
import { AppleAuth, buildSessionHeaders } from './auth';
import { encodePlist, parsePlist } from './plist';
import { generateCSR } from './csr';

const PROTOCOL_VERSION = 'QH65B2';
const CLIENT_ID = 'XABBG36SBA';
const BASE_URL = `https://developerservices2.apple.com/services/${PROTOCOL_VERSION}/`;
const SERVICES_BASE_URL = 'https://developerservices2.apple.com/services/v1/';

/** Raw transport function the extension build provides (libcurl-backed). */
export interface DoFetchOptions {
  method?: string;
  headers?: HeadersInit;
  body?: BodyInit | null;
  redirect?: 'manual' | 'follow' | 'error';
}
export type DoFetch = (url: string, options: DoFetchOptions) => Promise<Response>;

/** Adapt a `doFetch(url, options)` function to the AppleFetcher interface. */
export function fetcherFromDoFetch(doFetch: DoFetch): AppleFetcher {
  return {
    get(url, headers) {
      return doFetch(url, { method: 'GET', headers });
    },
    request(url, options) {
      return doFetch(url, {
        method: options?.method ?? 'GET',
        headers: options?.headers,
        body: options?.body,
        redirect: options?.redirect,
      });
    },
  };
}

/** Decode base64 (certificate/profile payloads) to bytes. */
function base64ToBytes(text: string): Uint8Array {
  const binary = atob(text.replace(/\s+/g, ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** JSON:API error list, when the response carries one. */
function readErrors(json: Record<string, unknown>): Array<Record<string, unknown>> {
  const errors = json['errors'];
  return Array.isArray(errors) ? (errors as Array<Record<string, unknown>>) : [];
}

/**
 * Apple Developer portal API. `auth` stays public so integration layers can
 * wrap `authenticate` / `handleTwoFactor` / `sendAuthRequest` at runtime.
 */
export class AppleAPI {
  public readonly auth: AppleAuth;
  private readonly fetcher: AppleFetcher;

  constructor(fetcher: AppleFetcher) {
    this.fetcher = fetcher;
    this.auth = new AppleAuth(fetcher);
  }

  /** Delegate to the GSA authentication chain; returns `{ session }`. */
  authenticate(
    appleID: string,
    password: string,
    anisetteData: AnisetteData,
    verificationHandler?: (ctx: TwoFactorContext) => void,
  ): Promise<{ session: AppleAPISession }> {
    return this.auth.authenticate(appleID, password, anisetteData, verificationHandler);
  }

  /** All teams visible to the account. */
  async fetchTeams(session: AppleAPISession): Promise<Team[]> {
    const plist = await this.plistRequest('listTeams.action', session, this.buildRequestBody({}));

    const resultCode = typeof plist['resultCode'] === 'number' ? plist['resultCode'] : undefined;
    if (resultCode !== undefined && resultCode !== 0) {
      const errorStr = String(plist['userString'] ?? plist['resultString'] ?? '');
      throw new Error(`Failed to fetch teams: ${errorStr} (${resultCode})`);
    }

    const teams = plist['teams'];
    if (!Array.isArray(teams) || teams.length === 0) {
      throw new Error('No teams found for this account');
    }
    return (teams as Array<Record<string, unknown>>).map((teamDict) => this.parseTeam(teamDict, session));
  }

  /** Preferred team: Individual → Free → first available. */
  async fetchTeam(session: AppleAPISession): Promise<Team> {
    const teams = await this.fetchTeams(session);
    const preferred = teams.find((team) => team.type === 'Individual') ?? teams.find((team) => team.type === 'Free');
    if (preferred) return preferred;
    if (teams.length > 0) return teams[0];
    throw new Error('No team found for this account');
  }

  /** Registered devices for the team. */
  async fetchDevices(session: AppleAPISession, team: Team): Promise<Device[]> {
    const plist = await this.plistRequest(
      'ios/listDevices.action',
      session,
      this.buildRequestBody({}, team),
    );
    const devices = plist['devices'];
    if (!Array.isArray(devices)) return [];
    return (devices as Array<Record<string, unknown>>).map((dict) => this.parseDevice(dict));
  }

  /** Register a device by UDID (name first, then identifier). */
  async registerDevice(
    session: AppleAPISession,
    team: Team,
    name: string,
    identifier: string,
  ): Promise<Device> {
    const plist = await this.plistRequest(
      'ios/addDevice.action',
      session,
      this.buildRequestBody({ deviceNumber: identifier, name }, team),
    );
    const deviceDict = plist['device'];
    if (!deviceDict || typeof deviceDict !== 'object') {
      const resultCode = plist['resultCode'];
      const detail = String(plist['userString'] ?? plist['resultString'] ?? 'Failed to register device');
      throw new Error(
        `Failed to register device: ${detail}${resultCode !== undefined ? ` (${String(resultCode)})` : ''}`,
      );
    }
    return this.parseDevice(deviceDict as Record<string, unknown>);
  }

  /** iOS development certificates for the team (services/v1 JSON:API). */
  async fetchCertificates(session: AppleAPISession, team: Team): Promise<Certificate[]> {
    const json = await this.sendServicesRequest('GET', `${SERVICES_BASE_URL}certificates`, session, team, {
      'filter[certificateType]': 'IOS_DEVELOPMENT',
    });
    const errors = readErrors(json);
    if (errors.length > 0) {
      const error = errors[0];
      throw new Error(`Failed to fetch certificates: ${String(error['detail'] ?? error['title'] ?? JSON.stringify(error))}`);
    }
    const data = json['data'];
    if (!Array.isArray(data)) return [];
    return (data as Array<Record<string, unknown>>).map((dict) => this.parseCertificate(dict));
  }

  /**
   * Create an IOS_DEVELOPMENT certificate from a fresh key pair: submit a CSR
   * via services/v1, then re-query to pick the issued certificate up by
   * machineName and attach the private key.
   */
  async addCertificate(
    session: AppleAPISession,
    team: Team,
    machineName: string,
  ): Promise<{ certificate: Certificate; privateKey: Uint8Array }> {
    const keyPair = (await crypto.subtle.generateKey(
      {
        name: 'RSASSA-PKCS1-v1_5',
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: 'SHA-1',
      },
      true,
      ['sign', 'verify'],
    )) as CryptoKeyPair;

    const csrText = new TextDecoder().decode(await generateCSR(keyPair.publicKey, keyPair.privateKey, machineName));

    const json = await this.sendServicesRequest('POST', `${SERVICES_BASE_URL}certificates`, session, team, {
      certificateType: 'IOS_DEVELOPMENT',
      csrContent: csrText,
      machineName,
    });
    const errors = readErrors(json);
    if (errors.length > 0) {
      // Include the full error payload so callers can key off resultCode
      // (e.g. 7460 = certificate limit reached).
      throw new Error(`Failed to create certificate: ${JSON.stringify(errors)}`);
    }

    const certificates = await this.fetchCertificates(session, team);
    const created = certificates.find((certificate) => certificate.machineName === machineName);
    if (!created) throw new Error('Failed to find newly created certificate');

    const privateKey = new Uint8Array(await crypto.subtle.exportKey('pkcs8', keyPair.privateKey));
    created.privateKey = privateKey;
    return { certificate: created, privateKey };
  }

  /** Revoke a certificate; an already-revoked one (7252) still counts. */
  async revokeCertificate(
    session: AppleAPISession,
    team: Team,
    certificate: Certificate,
  ): Promise<boolean> {
    const json = await this.sendServicesRequest(
      'DELETE',
      `${SERVICES_BASE_URL}certificates/${certificate.identifier}`,
      session,
      team,
    );
    const errors = readErrors(json);
    if (errors.length > 0) {
      const error = errors[0];
      if (Number(error['resultCode']) === 7252) return true;
      throw new Error(`Failed to revoke certificate: ${String(error['detail'] ?? error['title'] ?? 'Unknown error')}`);
    }
    return true;
  }

  /** App IDs registered for the team. */
  async fetchAppIDs(session: AppleAPISession, team: Team): Promise<AppID[]> {
    const plist = await this.plistRequest('ios/listAppIds.action', session, this.buildRequestBody({}, team));
    const appIds = plist['appIds'];
    if (!Array.isArray(appIds)) return [];
    return (appIds as Array<Record<string, unknown>>).map((dict) => this.parseAppID(dict));
  }

  /** Register a new App ID (explicit bundle identifier). */
  async addAppID(
    session: AppleAPISession,
    team: Team,
    name: string,
    bundleIdentifier: string,
  ): Promise<AppID> {
    const sanitizedName = name
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .replace(/[^a-zA-Z0-9\s]/g, '');
    const plist = await this.plistRequest(
      'ios/addAppId.action',
      session,
      this.buildRequestBody({ identifier: bundleIdentifier, name: sanitizedName }, team),
    );
    const appIdDict = plist['appId'];
    if (!appIdDict || typeof appIdDict !== 'object') {
      const resultCode = plist['resultCode'];
      const detail = String(plist['userString'] ?? plist['resultString'] ?? 'Failed to add App ID');
      throw new Error(
        `Failed to add App ID: ${detail}${resultCode !== undefined ? ` (${String(resultCode)})` : ''}`,
      );
    }
    return this.parseAppID(appIdDict as Record<string, unknown>);
  }

  /** App groups for the team. */
  async fetchAppGroups(session: AppleAPISession, team: Team): Promise<AppGroup[]> {
    const plist = await this.plistRequest(
      'ios/listApplicationGroups.action',
      session,
      this.buildRequestBody({}, team),
    );
    const groups = plist['applicationGroupList'];
    if (!Array.isArray(groups)) return [];
    return (groups as Array<Record<string, unknown>>).map((dict) => this.parseAppGroup(dict));
  }

  /** Team provisioning profile for an App ID (profile data + expiry). */
  async fetchProvisioningProfile(
    session: AppleAPISession,
    team: Team,
    appID: AppID,
  ): Promise<ProvisioningProfile> {
    const plist = await this.plistRequest(
      'ios/downloadTeamProvisioningProfile.action',
      session,
      this.buildRequestBody({ appIdId: appID.identifier, features: appID.features }, team),
    );
    const list = plist['provisioningProfiles'];
    const profileDict = (Array.isArray(list) && list.length > 0 ? list[0] : plist['provisioningProfile']) as
      | Record<string, unknown>
      | undefined;
    if (!profileDict || typeof profileDict !== 'object') {
      const resultCode = plist['resultCode'];
      const detail = String(plist['userString'] ?? plist['resultString'] ?? 'Failed to fetch provisioning profile');
      throw new Error(
        `Failed to fetch provisioning profile: ${detail}${resultCode !== undefined ? ` (${String(resultCode)})` : ''}`,
      );
    }
    return this.parseProvisioningProfile(profileDict);
  }

  // ---------- request helpers ----------

  /** POST an XML-plist request to a QH65B2 action and parse the response. */
  private async plistRequest(
    action: string,
    session: AppleAPISession,
    body: string,
  ): Promise<Record<string, unknown>> {
    const resp = await this.fetcher.request(`${BASE_URL}${action}?clientId=${CLIENT_ID}`, {
      method: 'POST',
      headers: buildSessionHeaders(session, session.anisetteData),
      body,
    });
    const text = (await resp.text()).trim();
    if (!text) {
      if (!resp.ok) throw new Error(`Apple request failed (${resp.status}) for ${action}`);
      return {};
    }
    const parsed = parsePlist(text) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== 'object') {
      throw new Error(`Failed to parse Apple response (${resp.status}): ${text.slice(0, 200)}`);
    }
    return parsed;
  }

  /** services/v1 JSON:API call; params ride in `urlEncodedQueryParams`. */
  private async sendServicesRequest(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    url: string,
    session: AppleAPISession,
    team: Team,
    additionalParameters: Record<string, string> = {},
  ): Promise<Record<string, unknown>> {
    const params = new URLSearchParams();
    params.set('teamId', team.identifier);
    for (const [key, value] of Object.entries(additionalParameters)) params.set(key, value);

    const anisette = session.anisetteData;
    const headers: Record<string, string> = {
      ...buildSessionHeaders(session, anisette),
      'Content-Type': 'application/vnd.api+json',
      Accept: 'application/vnd.api+json',
      'X-HTTP-Method-Override': method,
    };
    const resp = await this.fetcher.request(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ urlEncodedQueryParams: params.toString() }),
    });
    const text = (await resp.text()).trim();
    if (!text) return {};
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new Error(`Invalid services response (${resp.status}): ${text.slice(0, 200)}`);
    }
    if (!json || typeof json !== 'object') {
      throw new Error(`Invalid services response (${resp.status}): ${text.slice(0, 200)}`);
    }
    return json as Record<string, unknown>;
  }

  /** QH65B2 plist request body: clientId / protocolVersion / requestId. */
  private buildRequestBody(additionalParams: Record<string, unknown>, team?: Team): string {
    const params: Record<string, unknown> = {
      clientId: CLIENT_ID,
      protocolVersion: PROTOCOL_VERSION,
      requestId: crypto.randomUUID().toUpperCase(),
      ...additionalParams,
    };
    if (team) params['teamId'] = team.identifier;
    return new TextDecoder().decode(encodePlist(params));
  }

  // ---------- response parsers ----------

  private parseTeam(dict: Record<string, unknown>, session: AppleAPISession): Team {
    const normalizedType = String(dict['type'] ?? '').toLowerCase();
    let teamType: TeamType;
    switch (normalizedType) {
      case 'individual':
      case 'ind': {
        teamType = 'Individual';
        const memberships = dict['memberships'];
        if (Array.isArray(memberships) && memberships.length === 1) {
          const membership = memberships[0] as Record<string, unknown>;
          if (String(membership['name'] ?? '').toLowerCase().includes('free')) {
            teamType = 'Free';
          }
        }
        break;
      }
      case 'company/organization':
      case 'organization':
      case 'company_or_organization':
        teamType = 'Organization';
        break;
      default:
        teamType = 'Free';
    }

    return {
      identifier: String(dict['teamId'] ?? ''),
      name: String(dict['name'] ?? ''),
      type: teamType,
      account: {
        identifier: session.dsid,
        name: '',
        email: '',
      },
    };
  }

  private parseDevice(dict: Record<string, unknown>): Device {
    return {
      identifier: String(dict['deviceId'] ?? ''),
      name: String(dict['name'] ?? ''),
      model: String(dict['deviceClass'] ?? ''),
      status: dict['status'] === 'c' ? 'Enabled' : 'Disabled',
    };
  }

  private parseCertificate(dict: Record<string, unknown>): Certificate {
    const attrs = (dict['attributes'] ?? {}) as Record<string, unknown>;
    const identifier = String(
      dict['id'] ?? dict['certificateId'] ?? dict['serialNumber'] ?? attrs['serialNumber'] ?? '',
    );
    const content = dict['certContent'] ?? dict['certificate'] ?? attrs['certificateContent'];
    let publicKey: Uint8Array = new Uint8Array();
    if (typeof content === 'string' && content.length > 0) {
      publicKey = base64ToBytes(content);
    } else if (content instanceof Uint8Array) {
      publicKey = content;
    }
    return {
      identifier,
      machineName: String(dict['machineName'] ?? attrs['machineName'] ?? attrs['name'] ?? ''),
      publicKey,
    };
  }

  private parseAppID(dict: Record<string, unknown>): AppID {
    const features: Record<string, unknown> = {};
    const enabledFeatures = dict['enabledFeatures'];
    if (Array.isArray(enabledFeatures)) {
      for (const feature of enabledFeatures) features[String(feature)] = true;
    }
    const featuresDict = dict['features'];
    if (featuresDict && typeof featuresDict === 'object') {
      Object.assign(features, featuresDict);
    }
    return {
      identifier: String(dict['appIdId'] ?? ''),
      name: String(dict['name'] ?? ''),
      bundleIdentifier: String(dict['identifier'] ?? ''),
      features,
    };
  }

  private parseAppGroup(dict: Record<string, unknown>): AppGroup {
    return {
      identifier: String(dict['applicationGroup'] ?? ''),
      name: String(dict['name'] ?? ''),
      groupIdentifier: String(dict['identifier'] ?? ''),
    };
  }

  private parseProvisioningProfile(dict: Record<string, unknown>): ProvisioningProfile {
    const raw = dict['profileData'] ?? dict['encodedProfile'];
    let data: Uint8Array;
    if (raw instanceof Uint8Array) {
      data = raw;
    } else if (typeof raw === 'string' && raw.length > 0) {
      data = base64ToBytes(raw);
    } else {
      data = new Uint8Array();
    }

    const rawExpires = dict['expirationDate'] ?? dict['dateExpire'] ?? dict['dateExpure'];
    let expires: Date;
    if (rawExpires instanceof Date) {
      expires = rawExpires;
    } else if (typeof rawExpires === 'string' && rawExpires.length > 0) {
      expires = new Date(rawExpires);
    } else {
      expires = new Date();
    }

    return {
      identifier: String(dict['provisioningProfileId'] ?? dict['profileId'] ?? dict['id'] ?? ''),
      name: String(dict['name'] ?? ''),
      data,
      expires,
    };
  }
}
