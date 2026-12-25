/**
 * src/ui/components/printhouse/onboarding/GuidedPrinthouseJourney.tsx
 *
 * Core Guided Printhouse Onboarding Journey:
 * Transforms the industrial console into an approachable, trustworthy, 4-stage guided flow:
 * - Welcome: "Preparemos tu imprenta" with clear promise and dominant single action.
 * - Stage A: Tu imprenta (company profile + first production site).
 * - Stage B: Qué produces (4 canonical binding families with large icons).
 * - Stage C: Tus precios (integrated SimplifiedOnboardingJourney with real quote upload/calibration).
 * - Stage D: Revisar y continuar (readiness summary, governed submission, next concrete action).
 *
 * Governance & Architecture Invariants:
 * 1. Server-side price and matrix calculations exclusively (printhouseCalibrationApi).
 * 2. Strict tenant isolation with persisted draft continuity.
 * 3. Coexists with PrinthouseSetupHub without mutating auth or role grants.
 * 4. Zero false claims of "live marketplace" or "order dispatch ready".
 */

import React, { useState, useEffect, useCallback, useRef } from 'react';
import { 
    Building2, Layers, Tag, CheckCircle2, ArrowRight, 
    Sparkles, Shield, ArrowLeft, RefreshCw, AlertCircle, 
    HelpCircle, Sliders, FileText, ChevronRight, Check, AlertTriangle,
    Sun, Moon, Wrench, FileSpreadsheet, Bot
} from 'lucide-react';
import { useLocale } from '../../../i18n';
import { getAuthToken, getAuthUser } from '../../../lib/authStore';
import { getTheme, setTheme, subscribeTheme, Theme } from '../../../lib/themeStore';
import { 
    GuidedStage, 
    CompanyDraftData, 
    GuidedOnboardingDraft, 
    FamilyPricingSessionDraft,
    PricingMethodChoice,
    StageDerivationContext,
    loadGuidedOnboardingDraft, 
    saveGuidedOnboardingDraft,
    clearGuidedOnboardingDraft,
    createDefaultDraft,
    deriveServerStage,
    evaluateStageCCompletion,
    reconstructPricingContinuityFromServer
} from '../../../lib/onboardingDraftStore';
import { printhouseCalibrationApi } from '../../../lib/printhouseCalibrationApi';
import { ProductFamilyId, FamilyState } from '../../../types/printhouseOnboardingTypes';
import { normalizeUiError } from '../../../utils/errorUtils';
import { BindingIcon } from './BindingFamilyIcons';
import { GuidedStepCompany } from './GuidedStepCompany';
import { GuidedStepProducts } from './GuidedStepProducts';
import { GuidedStepReview } from './GuidedStepReview';
import { SimplifiedOnboardingJourney } from './SimplifiedOnboardingJourney';
import { CanonicalIndustrialPricingEditor, getInitialHydratedRates } from '../pricing/CanonicalIndustrialPricingEditor';
import { SUGGESTED_RATES_METADATA } from '../pricing/printhouseSuggestedRates';


interface GuidedPrinthouseJourneyProps {
    printerNodeId?: string;
    printerNodeName?: string;
    onOpenFullSetup: (targetTab?: string) => void;
    onComplete?: () => void;
}

export type DraftStorageStatus = 'saved' | 'saving' | 'unsaved' | 'storage_unavailable';

export const GuidedPrinthouseJourney: React.FC<GuidedPrinthouseJourneyProps> = ({
    printerNodeId,
    printerNodeName = 'Planta de Producción',
    onOpenFullSetup,
    onComplete
}) => {
    const { t, locale, setLocale } = useLocale();
    const user = getAuthUser();
    // Do not fall back to shared 'tenant-current'. Use the authenticated user's tenantId directly.
    const tenantId = (user?.tenantId || '').trim();

    // ── Persistent Draft State ──
    const [draft, setDraft] = useState<GuidedOnboardingDraft>(() => loadGuidedOnboardingDraft(tenantId));
    const [loadingData, setLoadingData] = useState<boolean>(true);
    const [serverData, setServerData] = useState<any>(null);
    const [networkError, setNetworkError] = useState<string | null>(null);
    const [storageStatus, setStorageStatus] = useState<DraftStorageStatus>('saved');

    const [theme, setLocalTheme] = useState<Theme>(() => getTheme());

    useEffect(() => {
        const unsubscribe = subscribeTheme((t) => setLocalTheme(t));
        return () => unsubscribe();
    }, []);

    // ── Readiness Refresh Freshness State ──
    const [isRefreshingReadiness, setIsRefreshingReadiness] = useState<boolean>(false);
    const [readinessError, setReadinessError] = useState<string | null>(null);
    const [companyFocusField, setCompanyFocusField] = useState<string | null>(null);

    // ── Stage C Pricing Verification and Save States ──
    const [templateSaveError, setTemplateSaveError] = useState<string | null>(null);
    const [isSavingTemplate, setIsSavingTemplate] = useState<boolean>(false);
    const [pricingFetchError, setPricingFetchError] = useState<string | null>(null);
    const [templatePendingVerification, setTemplatePendingVerification] = useState<boolean>(false);

    // Track mounted state to safely discard background updates after unmount
    const isMountedRef = useRef<boolean>(true);
    useEffect(() => {
        isMountedRef.current = true;

        return () => {
            isMountedRef.current = false;
        };
    }, []);

    // Track active tenant to discard out-of-order / delayed responses from previous identities
    const activeTenantRef = useRef<string>(tenantId);
    activeTenantRef.current = tenantId;
    const prevTenantRef = useRef<string>(tenantId);
    // Track whether initial mount stage reconciliation has executed
    const hasReconciledStageRef = useRef<boolean>(false);
    // Track if user explicitly navigated stages during the session
    const hasUserNavigatedRef = useRef<boolean>(false);

    // Initial server fetch on mount
    useEffect(() => {
        fetchServerState(tenantId, true);
    }, []);

    // Reset all internal state and reload draft whenever the authenticated tenant changes
    useEffect(() => {
        if (prevTenantRef.current === tenantId) {
            return;
        }
        prevTenantRef.current = tenantId;
        setServerData(null);
        setNetworkError(null);
        setReadinessError(null);
        setPricingFetchError(null);
        setTemplateSaveError(null);
        setTemplatePendingVerification(false);
        setFamilies({
            HARDCOVER: { id: 'HARDCOVER', titleKey: 'family.hardcover.title', descKey: 'family.hardcover.desc', status: 'PENDING', quoteCount: 0 },
            SOFTCOVER: { id: 'SOFTCOVER', titleKey: 'family.softcover.title', descKey: 'family.softcover.desc', status: 'PENDING', quoteCount: 0 },
            WIRE_O: { id: 'WIRE_O', titleKey: 'family.wireO.title', descKey: 'family.wireO.desc', status: 'PENDING', quoteCount: 0 },
            SADDLE_STITCH: { id: 'SADDLE_STITCH', titleKey: 'family.saddleStitch.title', descKey: 'family.saddleStitch.desc', status: 'PENDING', quoteCount: 0 }
        });
        hasReconciledStageRef.current = false;
        hasUserNavigatedRef.current = false;
        const freshDraft = loadGuidedOnboardingDraft(tenantId);
        setDraft(freshDraft);
        setStorageStatus('saved');
        fetchServerState(tenantId, true);
    }, [tenantId]);

    // ── 4 Families State ──
    const [families, setFamilies] = useState<Record<ProductFamilyId, FamilyState>>({
        HARDCOVER: {
            id: 'HARDCOVER',
            titleKey: 'family.hardcover.title',
            descKey: 'family.hardcover.desc',
            status: 'PENDING',
            quoteCount: 0
        },
        SOFTCOVER: {
            id: 'SOFTCOVER',
            titleKey: 'family.softcover.title',
            descKey: 'family.softcover.desc',
            status: 'PENDING',
            quoteCount: 0
        },
        WIRE_O: {
            id: 'WIRE_O',
            titleKey: 'family.wireO.title',
            descKey: 'family.wireO.desc',
            status: 'PENDING',
            quoteCount: 0
        },
        SADDLE_STITCH: {
            id: 'SADDLE_STITCH',
            titleKey: 'family.saddleStitch.title',
            descKey: 'family.saddleStitch.desc',
            status: 'PENDING',
            quoteCount: 0
        }
    });

    // Helper to persist draft and consume the boolean result from saveGuidedOnboardingDraft
    const persistDraft = useCallback((nextDraft: GuidedOnboardingDraft) => {
        const ok = saveGuidedOnboardingDraft(nextDraft);
        setStorageStatus(ok ? 'saved' : 'storage_unavailable');
        return ok;
    }, []);

    // Sync draft updates to localStorage and state
    const updateDraft = useCallback((updater: (prev: GuidedOnboardingDraft) => GuidedOnboardingDraft) => {
        setDraft(prev => {
            const next = updater(prev);
            persistDraft(next);
            return next;
        });
    }, [persistDraft]);

    // Fetch live onboarding data from server and reconcile with draft
    const fetchServerState = async (targetTenantId = tenantId, isMountReconcile = false) => {
        if (!targetTenantId) {
            setLoadingData(false);
            return;
        }
        setLoadingData(true);
        setIsRefreshingReadiness(true);
        setNetworkError(null);
        setReadinessError(null);

        try {
            const token = getAuthToken();
            setPricingFetchError(null);

            const [onboardingData, sessionsResult, revisionsResult] = await Promise.all([
                fetch('/api/printhouse/onboarding', {
                    headers: { 'Authorization': `Bearer ${token}` }
                }).then(async r => {
                    const json = await r.json().catch(() => ({}));
                    return { ok: r.ok && json.ok !== false, status: r.status, ...json };
                }).catch((err) => ({ ok: false, error: err.message })),
                printerNodeId
                    ? printhouseCalibrationApi.listSessions(printerNodeId).then(
                        data => ({ ok: true, data: Array.isArray(data) ? data : [] }),
                        err => ({ ok: false, error: err?.message || 'Error al consultar sesiones de calibración' })
                    )
                    : Promise.resolve({ ok: true, data: [] }),
                printerNodeId
                    ? printhouseCalibrationApi.listRevisions(printerNodeId).then(
                        data => ({ ok: true, data: Array.isArray(data) ? data : [] }),
                        err => ({ ok: false, error: err?.message || 'Error al consultar revisiones de tarifas' })
                    )
                    : Promise.resolve({ ok: true, data: [] })
            ]);
            const data = onboardingData;

            let serverSessions: any[] | null = null;
            let serverRevisions: any[] | null = null;
            if (sessionsResult.ok) {
                serverSessions = sessionsResult.data;
            } else {
                setPricingFetchError(sessionsResult.error);
            }
            if (revisionsResult.ok) {
                serverRevisions = revisionsResult.data;
            } else {
                setPricingFetchError(prev => prev ? `${prev} | ${revisionsResult.error}` : revisionsResult.error);
            }

            // Discard responses from previous identities if tenant switched while request was in-flight
            if (activeTenantRef.current !== targetTenantId) {
                return;
            }

            if (data && data.ok) {
                setServerData(data.data);
                const serverCompany = data.data?.company;
                const serverSites = data.data?.sites || [];
                const primarySite = serverSites[0];

                // Compute reconciled product families from server truth if persisted on server
                const serverFamiliesList = serverCompany?.selectedProductFamilies;
                const serverProductsConfirmed = Boolean(serverCompany?.productsConfirmed);

                const currentPersistedDraft = loadGuidedOnboardingDraft(targetTenantId);
                let reconciledFamilies = currentPersistedDraft.enabledFamilies;
                if (Array.isArray(serverFamiliesList)) {
                    reconciledFamilies = {
                        HARDCOVER: serverFamiliesList.includes('HARDCOVER'),
                        SOFTCOVER: serverFamiliesList.includes('SOFTCOVER'),
                        WIRE_O: serverFamiliesList.includes('WIRE_O'),
                        SADDLE_STITCH: serverFamiliesList.includes('SADDLE_STITCH')
                    };
                }

                // Authoritative server reconciliation for pricing continuity per product family:
                // Hydrate templateSaved, manualRatesSaved, calibrationAccepted, and pricingMethod from server records
                const reconciledPricingContinuity = reconstructPricingContinuityFromServer(
                    serverSessions,
                    serverRevisions,
                    currentPersistedDraft.pricingContinuity || {}
                );

                // Sync family visual status from reconciled pricing continuity
                // Clean residual DATA_VALIDATED when no active server evidence exists
                const nextFamiliesMap: Record<ProductFamilyId, FamilyState> = { ...families };
                for (const fid of ['HARDCOVER', 'SOFTCOVER', 'WIRE_O', 'SADDLE_STITCH'] as ProductFamilyId[]) {
                    const cont = reconciledPricingContinuity[fid];
                    if (cont?.calibrationAccepted) {
                        nextFamiliesMap[fid] = { ...nextFamiliesMap[fid], status: 'DATA_VALIDATED' };
                    } else if (cont?.templateSaved || cont?.manualRatesSaved) {
                        nextFamiliesMap[fid] = { ...nextFamiliesMap[fid], status: 'DATA_VALIDATED' };
                    } else {
                        // Invariant: Clean up residual DATA_VALIDATED when no active evidence exists
                        nextFamiliesMap[fid] = { ...nextFamiliesMap[fid], status: 'PENDING' };
                    }
                }
                setFamilies(nextFamiliesMap);

                // Authoritative server reconciliation for completedStages:
                // A local draft alone never certifies completion; server facts are primary truth.
                const isAccountCompleteOnServer = data.data?.readiness?.accountSetup?.status === 'COMPLETE';
                const isOpsCompleteOnServer = data.data?.readiness?.operationalConfiguration?.status === 'COMPLETE' || data.data?.readiness?.operationalReadiness?.status === 'COMPLETE';

                const stageCEvalOnServer = evaluateStageCCompletion(
                    data.data?.readiness,
                    reconciledFamilies,
                    reconciledPricingContinuity,
                    nextFamiliesMap
                );

                setDraft(prev => {
                    const editedFields = new Set(prev.company.userEditedFields || []);
                    const ackValues = prev.company.acknowledgedServerValues || {};

                    // Reconcile field: if user locally touched it, keep local draft.
                    // If clean (untouched), adopt server value if the key exists on server (even if '' or null).
                    // Only fallback to prev.company[field] if the server payload completely omitted the key (undefined).
                    const resolveField = (
                        field: keyof CompanyDraftData,
                        serverVal: string | null | undefined,
                        fallbackDefault: string = ''
                    ): string => {
                        if (editedFields.has(field)) {
                            return (prev.company[field] as string) ?? '';
                        }
                        if (serverVal !== undefined && serverVal !== null) {
                            return String(serverVal);
                        }
                        if (serverVal === null) {
                            return '';
                        }
                        return (prev.company[field] as string) || fallbackDefault;
                    };

                    const rawLegal = serverCompany?.legalName !== undefined ? serverCompany?.legalName : serverCompany?.companyName;
                    const serverLegalName = rawLegal !== undefined && rawLegal !== null ? String(rawLegal) : undefined;
                    const serverTrading = serverCompany?.tradingName !== undefined && serverCompany?.tradingName !== null ? String(serverCompany.tradingName) : (serverCompany && 'tradingName' in serverCompany ? '' : undefined);
                    const serverCountry = serverCompany?.country !== undefined && serverCompany?.country !== null ? String(serverCompany.country) : (primarySite?.country !== undefined && primarySite?.country !== null ? String(primarySite.country) : undefined);
                    
                    let serverCity: string | undefined = undefined;
                    if (primarySite?.city !== undefined && primarySite?.city !== null && primarySite.city !== 'Pending Setup') {
                        serverCity = String(primarySite.city);
                    } else if (serverCompany?.city !== undefined && serverCompany?.city !== null) {
                        serverCity = String(serverCompany.city);
                    } else if (serverCompany && 'city' in serverCompany) {
                        serverCity = '';
                    }

                    const serverAddress = serverCompany?.address !== undefined && serverCompany?.address !== null ? String(serverCompany.address) : (serverCompany && 'address' in serverCompany ? '' : undefined);
                    const serverPostalCode = serverCompany?.postalCode !== undefined && serverCompany?.postalCode !== null ? String(serverCompany.postalCode) : (serverCompany && 'postalCode' in serverCompany ? '' : undefined);
                    // For company phone & website: an authoritative field explicitly set to '' or null must clear the clean field.
                    // Fallback to primarySite values ONLY when the company field is truly absent (undefined).
                    let serverPhone: string | undefined = undefined;
                    if (serverCompany && 'phone' in serverCompany) {
                        serverPhone = serverCompany.phone !== undefined && serverCompany.phone !== null ? String(serverCompany.phone) : '';
                    } else if (primarySite?.phone !== undefined && primarySite?.phone !== null) {
                        serverPhone = String(primarySite.phone);
                    }

                    let serverWebsite: string | undefined = undefined;
                    if (serverCompany && 'website' in serverCompany) {
                        serverWebsite = serverCompany.website !== undefined && serverCompany.website !== null ? String(serverCompany.website) : '';
                    } else if (primarySite?.website !== undefined && primarySite?.website !== null) {
                        serverWebsite = String(primarySite.website);
                    }
                    const serverContact = serverCompany?.contactName !== undefined && serverCompany?.contactName !== null ? String(serverCompany.contactName) : (serverCompany && 'contactName' in serverCompany ? '' : undefined);
                    const serverTaxId = serverCompany?.taxId !== undefined && serverCompany?.taxId !== null ? String(serverCompany.taxId) : (serverCompany && 'taxId' in serverCompany ? '' : undefined);
                    const serverSiteName = primarySite?.siteName !== undefined && primarySite?.siteName !== null ? String(primarySite.siteName) : (primarySite && 'siteName' in primarySite ? '' : undefined);
                    const serverSiteTimezone = primarySite?.timezone !== undefined && primarySite?.timezone !== null ? String(primarySite.timezone) : (primarySite && 'timezone' in primarySite ? '' : undefined);
                    const serverPrimarySiteId = primarySite?.siteId || null;

                    const reconciledCompany: CompanyDraftData = {
                        ...prev.company,
                        legalName: resolveField('legalName', serverLegalName, prev.company.legalName),
                        tradingName: resolveField('tradingName', serverTrading),
                        country: resolveField('country', serverCountry, prev.company.country),
                        city: resolveField('city', serverCity, prev.company.city),
                        address: resolveField('address', serverAddress),
                        postalCode: resolveField('postalCode', serverPostalCode),
                        phone: resolveField('phone', serverPhone),
                        website: resolveField('website', serverWebsite),
                        contactName: resolveField('contactName', serverContact),
                        taxId: resolveField('taxId', serverTaxId),
                        siteName: resolveField('siteName', serverSiteName, prev.company.siteName || 'Planta Principal'),
                        siteTimezone: resolveField('siteTimezone', serverSiteTimezone, prev.company.siteTimezone),
                        primarySiteId: prev.company.primarySiteId || serverPrimarySiteId,
                        acknowledgedServerValues: {
                            ...ackValues,
                            ...(serverLegalName !== undefined ? { legalName: serverLegalName } : {}),
                            ...(serverTrading !== undefined ? { tradingName: serverTrading } : {}),
                            ...(serverCountry !== undefined ? { country: serverCountry } : {}),
                            ...(serverCity !== undefined ? { city: serverCity } : {}),
                            ...(serverAddress !== undefined ? { address: serverAddress } : {}),
                            ...(serverPostalCode !== undefined ? { postalCode: serverPostalCode } : {}),
                            ...(serverPhone !== undefined ? { phone: serverPhone } : {}),
                            ...(serverWebsite !== undefined ? { website: serverWebsite } : {}),
                            ...(serverContact !== undefined ? { contactName: serverContact } : {}),
                            ...(serverTaxId !== undefined ? { taxId: serverTaxId } : {}),
                            ...(serverSiteName !== undefined ? { siteName: serverSiteName } : {}),
                            ...(serverSiteTimezone !== undefined ? { siteTimezone: serverSiteTimezone } : {})
                        }
                    };

                    const updatedCompanyDraft = {
                        ...prev,
                        company: reconciledCompany
                    };

                    const reconciledCompletedStages = {
                        WELCOME: true,
                        COMPANY: isAccountCompleteOnServer || Boolean(prev.completedStages?.COMPANY),
                        PRODUCTS: serverProductsConfirmed || Boolean(prev.completedStages?.PRODUCTS),
                        PRICING: stageCEvalOnServer.isComplete,
                        REVIEW: Boolean(isAccountCompleteOnServer && stageCEvalOnServer.isComplete && isOpsCompleteOnServer)
                    };

                    // Runtime Reconciliation of First Pending Guided Stage:
                    // Only reconcile stage on initial mount when user hasn't explicitly navigated,
                    // or if current stage is unstarted/out-of-sync with authoritative server facts.
                    const hasPricingContinuity = Boolean(
                        reconciledPricingContinuity && 
                        Object.values(reconciledPricingContinuity).some((p: any) => p && (p.sessionId || p.offer || p.uploadedFileName || p.pricingMethod))
                    );

                    const derivationCtx: StageDerivationContext = {
                        draftStage: prev.currentStage,
                        completedStages: reconciledCompletedStages,
                        enabledFamilies: reconciledFamilies,
                        hasPricingContinuity,
                        pricingContinuity: reconciledPricingContinuity,
                        familiesState: nextFamiliesMap
                    };

                    const serverDerivedStage = deriveServerStage(data.data?.readiness, derivationCtx);

                    const isAccountComplete = data.data?.readiness?.accountSetup?.status === 'COMPLETE';
                    let reconciledStage = prev.currentStage;
                    // If this is initial mount or resuming a pending session, and user has not manually navigated:
                    if (isMountReconcile && !hasUserNavigatedRef.current && !hasReconciledStageRef.current) {
                        hasReconciledStageRef.current = true;
                        if (!isAccountComplete) {
                            if (prev.currentStage === 'WELCOME' && (!data.data?.readiness?.accountSetup?.completedRequirements || data.data.readiness.accountSetup.completedRequirements === 0)) {
                                reconciledStage = 'WELCOME';
                            } else {
                                reconciledStage = 'COMPANY';
                            }
                        } else {
                            // Account is complete on server.
                            // If draft stage was WELCOME, only resume forward if server has genuine product selection or confirmation:
                            if (prev.currentStage === 'WELCOME') {
                                if (serverProductsConfirmed || (Array.isArray(serverFamiliesList) && serverFamiliesList.length > 0)) {
                                    reconciledStage = serverDerivedStage;
                                } else {
                                    reconciledStage = 'WELCOME';
                                }
                            } else if (prev.currentStage === 'COMPANY') {
                                reconciledStage = serverDerivedStage;
                            } else if (prev.currentStage === 'PRODUCTS' && reconciledCompletedStages.PRODUCTS) {
                                reconciledStage = serverDerivedStage;
                            } else {
                                reconciledStage = prev.currentStage;
                            }
                        }
                    }

                    const updated: GuidedOnboardingDraft = {
                        ...updatedCompanyDraft,
                        enabledFamilies: reconciledFamilies,
                        pricingContinuity: reconciledPricingContinuity,
                        completedStages: reconciledCompletedStages,
                        currentStage: reconciledStage
                    };
                    persistDraft(updated);
                    return updated;
                });

                return {
                    ok: true,
                    pricingOk: Boolean(sessionsResult.ok && revisionsResult.ok),
                    pricingContinuity: reconciledPricingContinuity,
                    stageCEval: stageCEvalOnServer
                };
            } else {
                const errMsg = normalizeUiError(data, t('guided.review.refreshError') || 'No se pudieron recuperar los datos de la imprenta.');
                setNetworkError(errMsg);
                setReadinessError(errMsg);
                return {
                    ok: false,
                    pricingOk: false,
                    error: errMsg
                };
            }
        } catch (err: any) {
            if (activeTenantRef.current === targetTenantId) {
                const errMsg = normalizeUiError(err, t('guided.review.refreshError') || 'Error de red al conectar con el servidor.');
                setNetworkError(errMsg);
                setReadinessError(errMsg);
                return {
                    ok: false,
                    pricingOk: false,
                    error: errMsg
                };
            }
            return {
                ok: false,
                pricingOk: false,
                error: 'Tenant switched during request'
            };
        } finally {
            if (activeTenantRef.current === targetTenantId) {
                setLoadingData(false);
                setIsRefreshingReadiness(false);
            }
        }
    };

    // Stable continuity and family handlers for SimplifiedOnboardingJourney:
    // Preserves changes to activeRun, proposedPatch, offer, and comparisonData without introducing render loops.
    // Comprehensive comparison ensures every meaningful offer change (runs, prices, quantities, paper, finishes) is preserved.
    const handlePricingContinuityChange = useCallback((famId: ProductFamilyId, famDraft: any) => {
        updateDraft(prev => {
            const existing = prev.pricingContinuity?.[famId];
            if (existing) {
                const sameSession = existing.sessionId === famDraft.sessionId;
                const sameVariant = existing.selectedVariantId === famDraft.selectedVariantId;
                const sameStep = existing.step === famDraft.step;
                const sameEntry = existing.entryMode === famDraft.entryMode;
                const sameFile = existing.uploadedFileName === famDraft.uploadedFileName;
                
                // Compare activeRun by identity and status/revision
                const sameRun = (existing.activeRun === famDraft.activeRun) ||
                    (existing.activeRun?.id === famDraft.activeRun?.id && 
                     existing.activeRun?.status === famDraft.activeRun?.status &&
                     existing.activeRun?.revisionId === famDraft.activeRun?.revisionId &&
                     JSON.stringify(existing.activeRun || null) === JSON.stringify(famDraft.activeRun || null));

                // Compare proposedPatch
                const samePatch = (existing.proposedPatch === famDraft.proposedPatch) ||
                    (JSON.stringify(existing.proposedPatch || {}) === JSON.stringify(famDraft.proposedPatch || {}));

                // Compare comparisonData key fields and deep structure
                const sameComp = (existing.comparisonData === famDraft.comparisonData) ||
                    (existing.comparisonData?.enginePrice === famDraft.comparisonData?.enginePrice &&
                     existing.comparisonData?.originalPrice === famDraft.comparisonData?.originalPrice &&
                     existing.comparisonData?.difference === famDraft.comparisonData?.difference &&
                     existing.comparisonData?.isCalculated === famDraft.comparisonData?.isCalculated &&
                     JSON.stringify(existing.comparisonData || null) === JSON.stringify(famDraft.comparisonData || null));

                // Comprehensive offer comparison: preserve every meaningful offer change including
                // runs, quantities, prices, paper, pages, binding, finishes, and dimensions
                const sameOffer = (existing.offer === famDraft.offer) ||
                    (JSON.stringify(existing.offer || null) === JSON.stringify(famDraft.offer || null));

                const sameFlags = (existing.calibrationAccepted === famDraft.calibrationAccepted) &&
                    (existing.templateSaved === famDraft.templateSaved) &&
                    (existing.manualRatesSaved === famDraft.manualRatesSaved) &&
                    (existing.pricingMethod === famDraft.pricingMethod);

                if (sameSession && sameVariant && sameStep && sameEntry && sameFile && sameRun && samePatch && sameComp && sameOffer && sameFlags) {
                    return prev;
                }
            }
            return {
                ...prev,
                pricingContinuity: {
                    ...prev.pricingContinuity,
                    [famId]: famDraft
                }
            };
        });
    }, [updateDraft]);

    const handleFamiliesStateChange = useCallback((newFamilies: Record<ProductFamilyId, FamilyState>) => {
        setFamilies(newFamilies);
    }, []);

    // Stage Navigation
    const setStage = (stage: GuidedStage) => {
        hasUserNavigatedRef.current = true;
        updateDraft(prev => ({
            ...prev,
            currentStage: stage
        }));
    };

    // ── STAGE A HANDLER: Guardar datos de empresa y sede ──
    // Guarded against identity changes and unmount across all asynchronous boundaries.
    const handleSaveCompany = async (companyData: CompanyDraftData) => {
        const initiatingTenantId = activeTenantRef.current || tenantId;
        const token = getAuthToken();

        // 1. Update company profile
        const compRes = await fetch('/api/printhouse/onboarding/company-profile', {
            method: 'PATCH',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${token}`
            },
            body: JSON.stringify({
                companyName: companyData.legalName,
                legalName: companyData.legalName,
                tradingName: companyData.tradingName,
                country: companyData.country,
                city: companyData.city,
                address: companyData.address,
                postalCode: companyData.postalCode,
                phone: companyData.phone,
                website: companyData.website,
                contactName: companyData.contactName,
                taxId: companyData.taxId
            })
        });

        // Async Boundary 1 Check: Verify initiating identity before processing result or issuing next request
        if (!isMountedRef.current || activeTenantRef.current !== initiatingTenantId) {
            return;
        }

        if (!compRes.ok) {
            let errJson: any = null;
            try {
                errJson = await compRes.json();
            } catch (_) {}
            const errorMsg = normalizeUiError(errJson, `Error ${compRes.status}: Error al guardar los datos de empresa.`);
            throw new Error(errorMsg);
        }

        // 2. Ensure primary site exists or is completed (idempotent retry safe)
        const existingSites = serverData?.sites || [];
        const primarySite = existingSites[0];
        const knownSiteId = companyData.primarySiteId || primarySite?.siteId;

        const sitePayload = {
            siteName: companyData.siteName || 'Planta Principal',
            country: companyData.country,
            city: companyData.city,
            phone: companyData.phone,
            timezone: companyData.siteTimezone || (companyData.country === 'DE' ? 'Europe/Berlin' : companyData.country === 'GB' ? 'Europe/London' : 'Europe/Madrid')
        };

        let resolvedSiteId = knownSiteId || null;

        if (knownSiteId) {
            const siteRes = await fetch(`/api/printhouse/onboarding/sites/${knownSiteId}`, {
                method: 'PATCH',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${token}`
                },
                body: JSON.stringify(sitePayload)
            });

            // Async Boundary 2 Check
            if (!isMountedRef.current || activeTenantRef.current !== initiatingTenantId) {
                return;
            }

            if (!siteRes.ok) {
                let errJson: any = null;
                try {
                    errJson = await siteRes.json();
                } catch (_) {}
                const errorMsg = normalizeUiError(errJson, `Error ${siteRes.status}: Error al actualizar la sede de producción.`);
                throw new Error(errorMsg);
            }
        } else {
            const siteRes = await fetch('/api/printhouse/onboarding/sites', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${token}`
                },
                body: JSON.stringify(sitePayload)
            });

            // Async Boundary 2 Check
            if (!isMountedRef.current || activeTenantRef.current !== initiatingTenantId) {
                return;
            }

            if (!siteRes.ok) {
                let errJson: any = null;
                try {
                    errJson = await siteRes.json();
                } catch (_) {}
                const errorMsg = normalizeUiError(errJson, `Error ${siteRes.status}: Error al registrar la sede de producción.`);
                throw new Error(errorMsg);
            }
            try {
                const siteData = await siteRes.json();
                resolvedSiteId = siteData?.data?.id || siteData?.data?.siteId || siteData?.siteId || null;
            } catch (_) {}
        }

        // Final verification before updating draft or refreshing server state
        if (!isMountedRef.current || activeTenantRef.current !== initiatingTenantId) {
            return;
        }

        // 3. Update persistent draft and advance to Stage B. Clear dirty fields and set acknowledgedServerValues.
        updateDraft(prev => ({
            ...prev,
            company: {
                ...companyData,
                primarySiteId: resolvedSiteId || prev.company.primarySiteId,
                userEditedFields: [],
                acknowledgedServerValues: {
                    ...(prev.company.acknowledgedServerValues || {}),
                    legalName: companyData.legalName,
                    tradingName: companyData.tradingName,
                    country: companyData.country,
                    city: companyData.city,
                    address: companyData.address,
                    postalCode: companyData.postalCode,
                    phone: companyData.phone,
                    website: companyData.website,
                    contactName: companyData.contactName,
                    taxId: companyData.taxId,
                    siteName: companyData.siteName || 'Planta Principal',
                    siteTimezone: companyData.siteTimezone
                }
            },
            completedStages: {
                ...prev.completedStages,
                COMPANY: true
            },
            currentStage: 'PRODUCTS'
        }));

        await fetchServerState(initiatingTenantId);
    };

    // ── STAGE B HANDLERS: Qué produces ──
    const [uploadingProductsPdf, setUploadingProductsPdf] = useState<Partial<Record<ProductFamilyId, boolean>>>({});
    const [uploadProductsError, setUploadProductsError] = useState<Partial<Record<ProductFamilyId, string | null>>>({});
    const [paperDbImportedCount, setPaperDbImportedCount] = useState<number>(0);
    const [uploadingPaperDb, setUploadingPaperDb] = useState<boolean>(false);
    const [paperDbError, setPaperDbError] = useState<string | null>(null);
    const [uploadingLogistics, setUploadingLogistics] = useState<boolean>(false);
    const [logisticsFeedback, setLogisticsFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

    const handleAdoptStandardLogistics = async () => {
        setUploadingLogistics(true);
        setLogisticsFeedback(null);
        try {
            const token = getAuthToken();
            const res = await fetch(`/api/printhouses/${printerNodeId || 'site-1'}/freight-matrices`, {
                method: 'PUT',
                headers: {
                    'Content-Type': 'application/json',
                    ...(token ? { 'Authorization': `Bearer ${token}` } : {})
                },
                body: JSON.stringify({ adoptPlatformStandard: true })
            });
            if (res.ok) {
                setLogisticsFeedback({ type: 'success', message: t('accept.logisticsAdoptSuccess') });
            } else {
                setLogisticsFeedback({ type: 'error', message: t('accept.logisticsUploadErr') });
            }
        } catch (err: any) {
            setLogisticsFeedback({ type: 'error', message: err?.message || t('accept.logisticsUploadErr') });
        } finally {
            setUploadingLogistics(false);
        }
    };

    const handleUploadIndividualLogistics = async (file: File) => {
        setUploadingLogistics(true);
        setLogisticsFeedback(null);
        try {
            const token = getAuthToken();
            const formData = new FormData();
            formData.append('file', file);
            const res = await fetch(`/api/printhouses/${printerNodeId || 'site-1'}/freight-matrices/import-file`, {
                method: 'POST',
                headers: token ? { 'Authorization': `Bearer ${token}` } : undefined,
                body: formData
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok || !data.ok) {
                throw new Error(data.message || data.error || t('accept.logisticsUploadErr'));
            }
            setLogisticsFeedback({
                type: 'success',
                message: `${t('accept.logisticsUploadSuccess')} (${data.importedCount || 0})`
            });
        } catch (err: any) {
            setLogisticsFeedback({ type: 'error', message: err?.message || t('accept.logisticsUploadErr') });
        } finally {
            setUploadingLogistics(false);
        }
    };

    const handleUploadPaperDatabaseCsv = async (file: File) => {
        const token = getAuthToken();
        setUploadingPaperDb(true);
        setPaperDbError(null);
        try {
            let parsedRows: Array<{
                material_name: string;
                material_type: string;
                substrate_class: string;
                sheet_format: string;
                finish_type: string;
                gsm: number;
                cost_per_unit?: number;
            }> = [];

            const lowerFileName = (file.name || '').toLowerCase();
            const isBinaryCatalog =
                file.type === 'application/pdf' ||
                lowerFileName.endsWith('.pdf') ||
                lowerFileName.endsWith('.xlsx') ||
                lowerFileName.endsWith('.ods');

            if (isBinaryCatalog) {
                const formData = new FormData();
                formData.append('file', file);
                const parseRes = await fetch('/api/printhouse/onboarding/materials/parse-file', {
                    method: 'POST',
                    headers: token ? { 'Authorization': `Bearer ${token}` } : undefined,
                    body: formData
                });
                const parsePayload = await parseRes.json().catch(() => ({}));
                if (!parseRes.ok || !parsePayload.ok || !Array.isArray(parsePayload.materials)) {
                    throw new Error(parsePayload.message || t('guided.products.paperDbErrEmpty'));
                }
                parsedRows = parsePayload.materials;
            } else {
                const rawText = await file.text();
                const lines = rawText
                    .split(/\r?\n/)
                    .map(l => l.trim())
                    .filter(Boolean);

                for (let i = 0; i < lines.length; i++) {
                    const line = lines[i];
                    const sep = line.includes(';') ? ';' : ',';
                    const cols = line.split(sep).map(c => c.trim().replace(/^"|"$/g, ''));
                    if (cols.length < 2) continue;
                    // Skip header row
                    if (i === 0 && /(?:name|brand|sorte|papel|paper|gramm|gsm)/i.test(cols[0])) continue;

                    const name = cols[0];
                    const gsmVal = Number(String(cols[1] || '').replace(/[^0-9.,]/g, '').replace(',', '.'));
                    if (!name || !Number.isFinite(gsmVal) || gsmVal <= 0) continue;

                    const format = cols[2] && cols[2].length >= 3 ? cols[2] : '70x100';
                    const priceVal = cols[3] ? Number(String(cols[3]).replace(/[^0-9.,]/g, '').replace(',', '.')) : undefined;
                    const lowerName = name.toLowerCase();
                    const substrateClass = /(?:karton|board|cartulina|invercote)/.test(lowerName)
                        ? 'BOARD'
                        : /(?:bilderdruck|silk|matt|gloss|coated|estucado|magno|satin|g-print)/.test(lowerName)
                            ? 'COATED'
                            : 'UNCOATED';
                    const finishType = lowerName.includes('gloss') || lowerName.includes('glanz')
                        ? 'GLOSS'
                        : lowerName.includes('silk') || lowerName.includes('satin')
                            ? 'SILK'
                            : lowerName.includes('matt') || lowerName.includes('bilderdruck')
                                ? 'MATT'
                                : 'UNCOATED';

                    parsedRows.push({
                        material_name: `${name} ${gsmVal}g`,
                        material_type: 'PAPER',
                        substrate_class: substrateClass,
                        sheet_format: format,
                        finish_type: finishType,
                        gsm: Math.round(gsmVal),
                        ...(priceVal && Number.isFinite(priceVal) && priceVal > 0 ? { cost_per_unit: priceVal } : {})
                    });
                }
            }

            if (parsedRows.length === 0) {
                throw new Error(t('guided.products.paperDbErrEmpty'));
            }

            let createdCount = 0;
            if (printerNodeId && token) {
                for (const row of parsedRows.slice(0, 100)) {
                    const res = await fetch(`/api/printhouse/onboarding/sites/${encodeURIComponent(printerNodeId)}/materials`, {
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json',
                            'Authorization': `Bearer ${token}`
                        },
                        body: JSON.stringify(row)
                    });
                    if (res.ok) createdCount += 1;
                }
            } else {
                createdCount = parsedRows.length;
            }

            setPaperDbImportedCount(prev => prev + (createdCount || parsedRows.length));
        } catch (err: any) {
            setPaperDbError(normalizeUiError(err, t('guided.products.paperDbErrEmpty')));
        } finally {
            setUploadingPaperDb(false);
        }
    };

    const handleUploadQuoteFromProducts = async (familyId: ProductFamilyId, file: File) => {
        const token = getAuthToken();
        setUploadingProductsPdf(prev => ({ ...prev, [familyId]: true }));
        setUploadProductsError(prev => ({ ...prev, [familyId]: null }));

        try {
            const formData = new FormData();
            formData.append('file', file);
            if (printerNodeId) {
                formData.append('printerNodeId', printerNodeId);
            }

            let res = await fetch('/api/printhouse/onboarding/pricing/quote-evidence/upload', {
                method: 'POST',
                headers: token ? { 'Authorization': `Bearer ${token}` } : {},
                body: formData
            });

            let extractedData: any = null;
            if (!res.ok) {
                let errPayload: any = null;
                try { errPayload = await res.json(); } catch {}
                if (res.status === 409 && errPayload?.evidenceId) {
                    const existingRes = await fetch(`/api/printhouse/onboarding/pricing/quote-evidence/${encodeURIComponent(errPayload.evidenceId)}`, {
                        headers: token ? { 'Authorization': `Bearer ${token}` } : {}
                    });
                    if (existingRes.ok) {
                        const existingJson = await existingRes.json();
                        extractedData = existingJson?.data || existingJson;
                    }
                }
                if (!extractedData) {
                    throw new Error(errPayload?.message || errPayload?.error || t('compare.errProcessPdf'));
                }
            } else {
                const json = await res.json();
                extractedData = json?.data || json;
            }

            const rawOffers: any[] = extractedData?.offers || extractedData?.runs || [];
            if (!Array.isArray(rawOffers) || rawOffers.length === 0) {
                throw new Error(t('compare.errProcessPdf'));
            }

            const extractedRuns = rawOffers.map((off: any, idx: number) => {
                const q = Number(off.quantity);
                const mfg = Number(off.manufacturingPrice);
                const trans = Number(off.transportPrice ?? 0);
                const total = Number(off.quotedTotalPrice ?? (mfg + trans));
                const unit = Number(off.quotedUnitPrice ?? (total / (q || 1)));
                return {
                    id: off.id || `run-${idx + 1}`,
                    variantKey: off.variantKey || `run-${idx + 1}`,
                    quantity: q,
                    manufacturingPrice: mfg,
                    transportPrice: trans,
                    quotedTotalPrice: total,
                    quotedUnitPrice: unit,
                    computedTotalPrice: off.computedTotalPrice ?? total,
                    computedUnitPrice: off.computedUnitPrice ?? unit,
                    validationStatus: off.validationStatus || 'CONSISTENT',
                    paperVariant: off.variantName || off.paperVariant || extractedData?.specification?.interiorPaper || 'Standard',
                    deliveryOption: trans > 0 ? 'Freight' : 'Standard',
                    sourceText: off.sourceText,
                    provenance: off.provenance
                };
            });

            const spec = extractedData?.specification || {};
            const generatedRef = extractedData?.evidenceId || `REF-${Date.now().toString().slice(-4)}`;
            const initialVariantId = extractedRuns[0]?.id || extractedRuns[0]?.variantKey || 'run-1';
            const builtOffer: any = {
                family: spec.family || familyId,
                productTitle: extractedData?.printhouseName || extractedData?.productTitle || file.name.replace(/\.pdf$/i, ''),
                quoteRef: generatedRef,
                quoteReference: generatedRef,
                evidenceId: extractedData?.evidenceId || generatedRef,
                quoteDate: extractedData?.quoteDate || new Date().toISOString().split('T')[0],
                currency: 'EUR',
                widthMm: spec.formatWidthMm,
                heightMm: spec.formatHeightMm,
                formatWidthMm: spec.formatWidthMm,
                formatHeightMm: spec.formatHeightMm,
                interiorPages: spec.interiorPages || extractedData?.pageCount,
                pageCount: spec.interiorPages || extractedData?.pageCount,
                interiorPaper: spec.interiorPaper,
                interiorWeightGsm: spec.interiorWeightGsm,
                interiorColors: spec.interiorColors,
                coverPaper: spec.coverPaper,
                coverWeightGsm: spec.coverWeightGsm,
                coverColors: spec.coverColors,
                boardThicknessMm: spec.boardThicknessMm,
                bindingMethod: spec.bindingMethod,
                spineType: spec.spineType,
                lamination: spec.lamination,
                hasEndpapers: spec.hasEndpapers,
                endpaperPaper: spec.endpaperPaper,
                endpaperWeightGsm: spec.endpaperWeightGsm,
                endpaperColors: spec.endpaperColors,
                hasAmbiguity: Boolean(extractedData?.hasInconsistentOffers || (extractedData?.warnings && extractedData?.warnings.length > 0)),
                ambiguityDetails: extractedData?.warnings?.length ? extractedData.warnings.join(', ') : undefined,
                ambiguityNote: extractedData?.warnings?.length ? extractedData.warnings.join(', ') : undefined,
                hasDiscrepancy: Boolean(extractedData?.hasInconsistentOffers),
                deliveryCountry: spec.deliveryCountry,
                includesPaper: spec.includesPaper !== undefined ? spec.includesPaper : extractedData?.includesPaper,
                includesBinding: spec.includesBinding !== undefined ? spec.includesBinding : extractedData?.includesBinding,
                includesFinishing: spec.includesFinishing !== undefined ? spec.includesFinishing : extractedData?.includesFinishing,
                includesPackaging: spec.includesPackaging !== undefined ? spec.includesPackaging : extractedData?.includesPackaging,
                runs: extractedRuns
            };

            updateDraft(prev => ({
                ...prev,
                selectedFamilyId: familyId,
                pricingContinuity: {
                    ...prev.pricingContinuity,
                    [familyId]: {
                        ...(prev.pricingContinuity?.[familyId] || {
                            sessionId: null,
                            activeRun: null,
                            proposedPatch: {}
                        }),
                        pricingMethod: 'ASSISTANT',
                        entryMode: 'UPLOAD_PDF',
                        uploadedFileName: file.name,
                        step: 4,
                        selectedVariantId: initialVariantId,
                        offer: builtOffer,
                        lastSavedTimestamp: Date.now()
                    }
                }
            }));
        } catch (err: any) {
            setUploadProductsError(prev => ({
                ...prev,
                [familyId]: normalizeUiError(err, t('compare.errProcessPdf'))
            }));
        } finally {
            setUploadingProductsPdf(prev => ({ ...prev, [familyId]: false }));
        }
    };

    const handleToggleFamily = (familyId: ProductFamilyId) => {
        updateDraft(prev => ({
            ...prev,
            enabledFamilies: {
                ...prev.enabledFamilies,
                [familyId]: !prev.enabledFamilies[familyId]
            }
        }));
    };

    const handleSelectActiveFamily = (familyId: ProductFamilyId) => {
        updateDraft(prev => ({
            ...prev,
            selectedFamilyId: familyId
        }));
    };

    const handleContinueToPricing = async () => {
        const initiatingTenantId = activeTenantRef.current || tenantId;
        const token = getAuthToken();
        const enabledFamilyKeys = (['HARDCOVER', 'SOFTCOVER', 'WIRE_O', 'SADDLE_STITCH'] as ProductFamilyId[])
            .filter(fid => draft.enabledFamilies[fid]);

        // Optimistic / local draft update
        updateDraft(prev => ({
            ...prev,
            completedStages: {
                ...prev.completedStages,
                PRODUCTS: true
            },
            currentStage: 'PRICING'
        }));

        // Authoritative server persistence across devices/browsers
        try {
            await fetch('/api/printhouse/onboarding/company-profile', {
                method: 'PATCH',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${token}`
                },
                body: JSON.stringify({
                    selectedProductFamilies: enabledFamilyKeys,
                    productsConfirmed: true
                })
            });
            if (isMountedRef.current && activeTenantRef.current === initiatingTenantId) {
                await fetchServerState(initiatingTenantId);
            }
        } catch (e) {
            console.warn('[Onboarding] Error persisting product families to server:', e);
        }
    };

    // 4-Stage Stepper Header Info
    const stageItems = [
        { key: 'COMPANY', num: 1, label: t('guided.stage.company') || 'Tu imprenta', icon: Building2 },
        { key: 'PRODUCTS', num: 2, label: t('guided.stage.products') || 'Qué produces', icon: Layers },
        { key: 'PRICING', num: 3, label: t('guided.stage.pricing') || 'Tus precios', icon: Tag },
        { key: 'REVIEW', num: 4, label: t('guided.stage.review') || 'Revisar y continuar', icon: CheckCircle2 }
    ];

    if (loadingData && !serverData) {
        return (
            <div className="flex items-center justify-center min-h-[60vh]">
                <div className="flex flex-col items-center gap-3">
                    <RefreshCw size={32} className="animate-spin text-[#dc0000]" />
                    <span className="text-xs font-semibold text-zinc-500">
                        {t('guided.loadingWorkspace') || 'Cargando asistente guiado de imprenta…'}
                    </span>
                </div>
            </div>
        );
    }

    return (
        <div className="min-h-screen bg-[#fafafa] dark:bg-[#0e0e0f] text-zinc-900 dark:text-zinc-100 flex flex-col">
            {/* Top Navigation & Brand Bar */}
            <header className="sticky top-0 z-30 bg-white/90 dark:bg-[#131314]/90 backdrop-blur-md border-b border-zinc-200 dark:border-zinc-800 px-4 sm:px-8 py-3.5 flex items-center justify-between">
                <div className="flex items-center gap-3">
                    <div className="w-8 h-8 rounded-xl bg-[#dc0000] text-white flex items-center justify-center font-black text-sm shadow-xs">
                        P
                    </div>
                    <div>
                        <div className="text-sm font-black tracking-tight flex items-center gap-2">
                            <span>PrintPrice Pro</span>
                            <span className="text-[10px] font-bold text-zinc-400 dark:text-zinc-500 bg-zinc-100 dark:bg-zinc-800 px-2 py-0.5 rounded">
                                {t('guided.badge') || 'Alta Guiada'}
                            </span>
                        </div>
                    </div>
                </div>

                <div className="flex items-center gap-3">
                    {/* Storage Feedback Indicator */}
                    <div 
                        data-testid="guided-storage-status"
                        className={`hidden sm:flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[11px] font-bold border transition-colors ${
                            storageStatus === 'saved'
                                ? 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800'
                                : storageStatus === 'storage_unavailable'
                                    ? 'bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 border-amber-300 dark:border-amber-800'
                                    : storageStatus === 'saving'
                                        ? 'bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300 border-blue-200 dark:border-blue-800'
                                        : 'bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-400 border-zinc-200 dark:border-zinc-700'
                        }`}
                        title={storageStatus === 'storage_unavailable' ? t('guided.storage.unavailable') || 'Almacenamiento no disponible' : undefined}
                    >
                        {storageStatus === 'saved' && (
                            <>
                                <Check size={12} className="text-emerald-600 dark:text-emerald-400" />
                                <span>{t('guided.storage.saved') || 'Borrador guardado'}</span>
                            </>
                        )}
                        {storageStatus === 'saving' && (
                            <>
                                <RefreshCw size={12} className="animate-spin text-blue-600" />
                                <span>{t('guided.storage.saving') || 'Guardando...'}</span>
                            </>
                        )}
                        {storageStatus === 'unsaved' && (
                            <span>{t('guided.storage.unsaved') || 'Cambios sin guardar'}</span>
                        )}
                        {storageStatus === 'storage_unavailable' && (
                            <>
                                <AlertTriangle size={12} className="text-amber-600 dark:text-amber-400" />
                                <span>{t('guided.storage.unavailable') || 'Almacenamiento no disponible'}</span>
                            </>
                        )}
                    </div>

                    {/* Theme Switcher */}
                    <button
                        type="button"
                        onClick={() => {
                            const nextTheme = theme === 'dark' ? 'light' : 'dark';
                            setTheme(nextTheme);
                        }}
                        aria-label={`Switch theme (current: ${theme})`}
                        className="p-1.5 bg-zinc-100 dark:bg-zinc-800 hover:bg-zinc-200 dark:hover:bg-zinc-700 text-zinc-800 dark:text-zinc-200 rounded-lg text-xs font-bold transition-colors cursor-pointer border border-zinc-200 dark:border-zinc-700 flex items-center justify-center"
                        title={theme === 'dark' ? 'Cambiar a modo claro' : 'Cambiar a modo oscuro'}
                    >
                        {theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />}
                    </button>

                    {/* Language Switcher */}
                    <button
                        type="button"
                        onClick={() => {
                            const nextLoc = locale === 'en' ? 'es' : locale === 'es' ? 'de' : 'en';
                            setLocale(nextLoc);
                        }}
                        aria-label={`Switch language (current: ${locale.toUpperCase()})`}
                        className="px-2.5 py-1.5 bg-zinc-100 dark:bg-zinc-800 hover:bg-zinc-200 dark:hover:bg-zinc-700 text-zinc-800 dark:text-zinc-200 rounded-lg text-xs font-bold transition-colors cursor-pointer border border-zinc-200 dark:border-zinc-700"
                    >
                        {locale.toUpperCase()}
                    </button>

                    {/* Open Advanced Hub */}
                    <button
                        type="button"
                        onClick={() => onOpenFullSetup('OVERVIEW')}
                        className="hidden sm:flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 text-xs font-semibold text-zinc-700 dark:text-zinc-300 transition-colors cursor-pointer"
                    >
                        <Sliders size={13} />
                        <span>{t('guided.action.openFullSetup') || 'Abrir configuración completa'}</span>
                    </button>

                </div>
            </header>

            {/* Main Stage Stepper Indicator (Visible during stages A..D) */}
            {draft.currentStage !== 'WELCOME' && (
                <div className="bg-white dark:bg-[#131314] border-b border-zinc-200 dark:border-zinc-800 px-4 sm:px-8 py-3">
                    <div className="max-w-4xl mx-auto flex items-center justify-between">
                        {stageItems.map((item, idx) => {
                            const Icon = item.icon;
                            const isActive = draft.currentStage === item.key;
                            const isCompleted = Boolean(draft.completedStages?.[item.key as keyof typeof draft.completedStages]);

                            return (
                                <React.Fragment key={item.key}>
                                    <button
                                        type="button"
                                        onClick={() => setStage(item.key as GuidedStage)}
                                        className={`flex items-center gap-2 text-xs font-bold transition-all cursor-pointer ${
                                            isActive
                                                ? 'text-[#dc0000]'
                                                : isCompleted
                                                    ? 'text-zinc-700 dark:text-zinc-300 hover:text-zinc-900'
                                                    : 'text-zinc-400 dark:text-zinc-600'
                                        }`}
                                    >
                                        <div className={`w-6 h-6 rounded-full flex items-center justify-center text-[11px] font-black transition-colors ${
                                            isActive
                                                ? 'bg-[#dc0000] text-white shadow-2xs'
                                                : isCompleted
                                                    ? 'bg-emerald-600 text-white'
                                                    : 'bg-zinc-200 dark:bg-zinc-800 text-zinc-500'
                                        }`}>
                                            {isCompleted ? '✓' : item.num}
                                        </div>
                                        <span className="hidden sm:inline">{item.label}</span>
                                    </button>

                                    {idx < stageItems.length - 1 && (
                                        <div className="flex-1 max-w-[48px] sm:max-w-[72px] h-[2px] mx-2 bg-zinc-200 dark:bg-zinc-800" />
                                    )}
                                </React.Fragment>
                            );
                        })}
                    </div>
                </div>
            )}

            {/* Error Notification if any */}
            {networkError && (
                <div className="max-w-4xl mx-auto px-4 mt-4 w-full">
                    <div className="p-3 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900 text-amber-900 dark:text-amber-200 text-xs font-medium flex items-center justify-between gap-3">
                        <div className="flex items-center gap-2">
                            <AlertCircle size={16} className="text-amber-600 shrink-0" />
                            <span>{networkError}</span>
                        </div>
                        <button
                            type="button"
                            onClick={fetchServerState}
                            className="px-2.5 py-1 bg-amber-600 text-white font-bold rounded-lg text-xs hover:bg-amber-700 transition-colors"
                        >
                            {t('common.retry') || 'Reintentar'}
                        </button>
                    </div>
                </div>
            )}

            {/* Body View Container */}
            <main className="flex-1 px-4 sm:px-8 py-8 sm:py-12 max-w-5xl mx-auto w-full">
                {/* ── WELCOME VIEW ── */}
                {draft.currentStage === 'WELCOME' && (
                    <div className="max-w-3xl mx-auto text-center space-y-8 py-6 sm:py-12">
                        <div className="space-y-4">
                            <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 text-[#dc0000] text-xs font-bold">
                                <Sparkles size={14} />
                                <span>{t('guided.welcome.badge') || 'Nueva experiencia guiada'}</span>
                            </div>

                            <h1 className="text-3xl sm:text-5xl font-black text-zinc-900 dark:text-zinc-100 tracking-tight leading-tight">
                                {t('guided.welcome.title') || 'Preparemos tu imprenta'}
                            </h1>

                            <p className="text-base sm:text-lg text-zinc-600 dark:text-zinc-400 max-w-xl mx-auto leading-relaxed">
                                {t('guided.welcome.subtitle') || 'Cuéntanos qué produces y utiliza tus presupuestos para configurar tus precios sin complicaciones técnicas.'}
                            </p>
                        </div>

                        {/* 4 Core Stages Overview */}
                        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 text-left max-w-4xl mx-auto">
                            <div className="p-4 sm:p-5 rounded-2xl bg-white dark:bg-[#18181b] border border-zinc-200 dark:border-zinc-800 shadow-2xs space-y-2">
                                <div className="p-2.5 rounded-xl bg-red-50 dark:bg-red-950/40 text-[#dc0000] w-fit">
                                    <Building2 size={18} />
                                </div>
                                <h3 className="text-sm font-bold text-zinc-900 dark:text-zinc-100">
                                    {t('guided.welcome.point1Title') || '1. Tu taller'}
                                </h3>
                                <p className="text-xs text-zinc-500 dark:text-zinc-400">
                                    {t('guided.welcome.point1Desc') || 'Datos esenciales de identidad y primera planta sin formularios interminables.'}
                                </p>
                            </div>

                            <div className="p-4 sm:p-5 rounded-2xl bg-white dark:bg-[#18181b] border border-zinc-200 dark:border-zinc-800 shadow-2xs space-y-2">
                                <div className="p-2.5 rounded-xl bg-red-50 dark:bg-red-950/40 text-[#dc0000] w-fit">
                                    <Layers size={18} />
                                </div>
                                <h3 className="text-sm font-bold text-zinc-900 dark:text-zinc-100">
                                    {t('guided.welcome.point2Title') || '2. Qué produces'}
                                </h3>
                                <p className="text-xs text-zinc-500 dark:text-zinc-400">
                                    {t('guided.welcome.point2Desc') || 'Declara tus familias reales: Tapa dura, Rústica, Wire-O o Grapado.'}
                                </p>
                            </div>

                            <div className="p-4 sm:p-5 rounded-2xl bg-white dark:bg-[#18181b] border border-zinc-200 dark:border-zinc-800 shadow-2xs space-y-2">
                                <div className="p-2.5 rounded-xl bg-red-50 dark:bg-red-950/40 text-[#dc0000] w-fit">
                                    <Tag size={18} />
                                </div>
                                <h3 className="text-sm font-bold text-zinc-900 dark:text-zinc-100">
                                    {t('guided.welcome.point3Title') || '3. Tus precios'}
                                </h3>
                                <p className="text-xs text-zinc-500 dark:text-zinc-400">
                                    {t('guided.welcome.point3Desc') || 'Elige entre plantilla base, asistente de calibración IA o tarifas manuales.'}
                                </p>
                            </div>

                            <div className="p-4 sm:p-5 rounded-2xl bg-white dark:bg-[#18181b] border border-zinc-200 dark:border-zinc-800 shadow-2xs space-y-2">
                                <div className="p-2.5 rounded-xl bg-red-50 dark:bg-red-950/40 text-[#dc0000] w-fit">
                                    <CheckCircle2 size={18} />
                                </div>
                                <h3 className="text-sm font-bold text-zinc-900 dark:text-zinc-100">
                                    {t('guided.welcome.point4Title') || '4. Revisión y pasos'}
                                </h3>
                                <p className="text-xs text-zinc-500 dark:text-zinc-400">
                                    {t('guided.welcome.point4Desc') || 'Revisa el estado de cada familia y gestiona la activación comercial.'}
                                </p>
                            </div>
                        </div>


                        {/* Dominant Primary Action & Secondary Links */}
                        <div className="space-y-4 pt-2">
                            <button
                                type="button"
                                onClick={() => {
                                    setStage('COMPANY');
                                }}
                                className="px-8 py-3.5 bg-[#dc0000] hover:bg-[#b50000] text-white text-sm font-black rounded-2xl shadow-xs hover:shadow-md transition-all inline-flex items-center gap-2.5 cursor-pointer"
                            >
                                <span>
                                    {draft.completedStages.COMPANY || serverData?.readiness?.accountSetup?.status === 'COMPLETE'
                                        ? (t('guided.welcome.ctaContinue') || 'Continuar configuración') 
                                        : (t('guided.welcome.ctaStart') || 'Comenzar configuración')}
                                </span>
                                <ArrowRight size={16} />
                            </button>

                            <div className="flex items-center justify-center gap-6 text-xs text-zinc-500">
                                <button
                                    type="button"
                                    onClick={() => onOpenFullSetup('OVERVIEW')}
                                    className="hover:text-zinc-800 dark:hover:text-zinc-200 underline underline-offset-4 cursor-pointer"
                                >
                                    {t('guided.action.openFullSetup') || 'Abrir configuración completa'}
                                </button>
                                <span>·</span>
                                <span className="flex items-center gap-1">
                                    <Shield size={13} className="text-emerald-600" />
                                    <span>{t('guided.welcome.draftAutoSave') || 'Progreso guardado automáticamente'}</span>
                                </span>
                            </div>
                        </div>
                    </div>
                )}

                {/* ── STAGE A: Tu imprenta ── */}
                {draft.currentStage === 'COMPANY' && (
                    <GuidedStepCompany
                        initialCompany={draft.company}
                        focusField={companyFocusField}
                        onSaveAndContinue={handleSaveCompany}
                        onDraftChange={(nextCompany) => {
                            updateDraft(prev => ({
                                ...prev,
                                company: nextCompany
                            }));
                        }}
                        onBackToWelcome={() => setStage('WELCOME')}
                        onOpenFullSetup={() => onOpenFullSetup('COMPANY')}
                    />
                )}

                {/* ── STAGE B: Qué produces ── */}
                {draft.currentStage === 'PRODUCTS' && (
                    <GuidedStepProducts
                        families={families}
                        enabledFamilies={draft.enabledFamilies}
                        selectedFamilyId={draft.selectedFamilyId}
                        pricingContinuity={draft.pricingContinuity}
                        uploadingByFamily={uploadingProductsPdf}
                        uploadErrorsByFamily={uploadProductsError}
                        onUploadFamilyQuote={handleUploadQuoteFromProducts}
                        paperDbImportedCount={paperDbImportedCount}
                        uploadingPaperDb={uploadingPaperDb}
                        paperDbError={paperDbError}
                        onUploadPaperDatabaseCsv={handleUploadPaperDatabaseCsv}
                        uploadingLogistics={uploadingLogistics}
                        logisticsFeedback={logisticsFeedback}
                        onAdoptStandardLogistics={handleAdoptStandardLogistics}
                        onUploadIndividualLogistics={handleUploadIndividualLogistics}
                        onToggleFamily={handleToggleFamily}
                        onSelectActiveFamily={handleSelectActiveFamily}
                        onContinueToPricing={handleContinueToPricing}
                        onBackToCompany={() => setStage('COMPANY')}
                        onOpenFullSetup={() => onOpenFullSetup('CAPABILITIES')}
                    />
                )}

                {/* ── STAGE C: Tus precios ── */}
                {draft.currentStage === 'PRICING' && (() => {
                    const enabledFamilyIds = (['HARDCOVER', 'SOFTCOVER', 'WIRE_O', 'SADDLE_STITCH'] as ProductFamilyId[])
                        .filter(fid => draft.enabledFamilies[fid]);
                    const effectiveActiveFamilyId = enabledFamilyIds.includes(draft.selectedFamilyId)
                        ? draft.selectedFamilyId
                        : (enabledFamilyIds[0] || 'HARDCOVER');

                    const currentFamilyDraft = draft.pricingContinuity?.[effectiveActiveFamilyId];
                    const activeMethod: PricingMethodChoice | undefined = currentFamilyDraft?.pricingMethod || (
                        (currentFamilyDraft?.sessionId || currentFamilyDraft?.offer || currentFamilyDraft?.uploadedFileName)
                            ? 'ASSISTANT'
                            : undefined
                    );

                    const handleSelectMethod = (method: PricingMethodChoice) => {

                        updateDraft(prev => ({
                            ...prev,
                            selectedFamilyId: effectiveActiveFamilyId,
                            pricingContinuity: {
                                ...prev.pricingContinuity,
                                [effectiveActiveFamilyId]: {
                                    ...(prev.pricingContinuity?.[effectiveActiveFamilyId] || {
                                        sessionId: null,
                                        activeRun: null,
                                        selectedVariantId: null,
                                        proposedPatch: {},
                                        entryMode: 'UPLOAD_PDF',
                                        uploadedFileName: null,
                                        step: 2
                                    }),
                                    pricingMethod: method,
                                    lastSavedTimestamp: Date.now()
                                }
                            }
                        }));
                    };

                    const handleClearMethod = () => {
                        updateDraft(prev => ({
                            ...prev,
                            pricingContinuity: {
                                ...prev.pricingContinuity,
                                [effectiveActiveFamilyId]: {
                                    ...(prev.pricingContinuity?.[effectiveActiveFamilyId] as any),
                                    pricingMethod: undefined,
                                    lastSavedTimestamp: Date.now()
                                }
                            }
                        }));
                    };

                    const activeCont = draft.pricingContinuity?.[effectiveActiveFamilyId];
                    const isCalculatorActive = activeMethod === 'ASSISTANT' && Boolean(
                        activeCont?.uploadedFileName ||
                        String(activeCont?.evidenceId || activeCont?.offer?.quoteRef || '').startsWith('qdoc-')
                    );

                    return (
                        <div className="space-y-6">
                            {/* Stage C Header */}
                            <div className="flex flex-col sm:flex-row sm:items-center justify-between pb-3 border-b border-zinc-200 dark:border-zinc-800 gap-3">
                                <div>
                                    <span className="text-[11px] font-black uppercase tracking-widest text-[#dc0000]">
                                        {t('guided.stageC.badge') || 'Etapa 3 de 4 · Tus precios'}
                                    </span>
                                    <h2 className="text-2xl font-black text-zinc-900 dark:text-zinc-100 tracking-tight">
                                        {isCalculatorActive
                                            ? (t('guided.stageC.titleCalculator') || 'Check your prices for all products')
                                            : (t('guided.stageC.titleNeutral') || 'Configura tus tarifas y precios de fabricación')}
                                    </h2>
                                    <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
                                        {activeMethod ? (
                                            <>
                                                {t(families[effectiveActiveFamilyId]?.titleKey || 'family.hardcover.title')} · {
                                                    activeMethod === 'TEMPLATE'
                                                        ? (t('guided.pricing.methodTemplateBadge') || 'Plantilla de referencia')
                                                        : activeMethod === 'ASSISTANT'
                                                            ? (t('guided.pricing.methodAiBadge') || 'Asistente de calibración IA')
                                                            : (t('guided.pricing.methodManualBadge') || 'Configuración manual de tarifas')
                                                }
                                            </>
                                        ) : (
                                            t('guided.stageC.subtitleNeutral') || 'Elige cómo definir tus costes por familia de producto: plantilla estándar, asistente IA con presupuesto o tarifas manuales.'
                                        )}
                                    </p>

                                </div>
                                <div className="flex items-center gap-2 shrink-0">
                                    {activeMethod && !isCalculatorActive && (
                                        <button
                                            type="button"
                                            onClick={handleClearMethod}
                                            className="px-3.5 py-1.5 rounded-xl border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 text-xs font-bold transition-colors cursor-pointer text-zinc-700 dark:text-zinc-300"
                                        >
                                            {t('guided.pricing.changeMethod') || 'Cambiar método'}
                                        </button>
                                    )}
                                    <button
                                        type="button"
                                        onClick={() => setStage('REVIEW')}
                                        className="px-4 py-2 rounded-xl bg-zinc-100 dark:bg-zinc-800 hover:bg-zinc-200 dark:hover:bg-zinc-700 text-xs font-bold transition-colors flex items-center gap-1.5 cursor-pointer"
                                    >
                                        <span>{t('guided.action.skipToReview') || 'Ir a resumen final'}</span>
                                        <ArrowRight size={14} />
                                    </button>
                                </div>
                            </div>

                            {/* Enabled Families Selector: hidden in calculator-first ASSISTANT mode since products are chosen directly inside the calculator */}
                            {!isCalculatorActive && (
                            <div className="flex flex-wrap items-center justify-between gap-3 p-3 rounded-2xl bg-zinc-100/70 dark:bg-zinc-900/50 border border-zinc-200 dark:border-zinc-800">
                                <div className="flex flex-wrap items-center gap-2">
                                    <span className="text-xs font-bold text-zinc-500 mr-1">
                                        {t('guided.pricing.familyLabel') || 'Familia'}:
                                    </span>
                                    {enabledFamilyIds.map(fid => {
                                        const fam = families[fid];
                                        const isSelected = fid === effectiveActiveFamilyId;
                                        const famMethod = draft.pricingContinuity?.[fid]?.pricingMethod;
                                        return (
                                            <button
                                                key={fid}
                                                type="button"
                                                onClick={() => handleSelectActiveFamily(fid)}
                                                className={`px-3 py-1.5 rounded-xl text-xs font-bold transition-all flex items-center gap-2 cursor-pointer ${
                                                    isSelected
                                                        ? 'bg-white dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 shadow-xs border border-zinc-300 dark:border-zinc-600'
                                                        : 'text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-200'
                                                }`}
                                            >
                                                <BindingIcon family={fid} size={15} />
                                                <span>{t(fam?.titleKey || fid)}</span>
                                                {famMethod && (
                                                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-zinc-200 dark:bg-zinc-700 text-zinc-700 dark:text-zinc-300">
                                                        {famMethod === 'TEMPLATE'
                                                            ? (t('guided.pricing.badgeTemplate') || 'Plantilla')
                                                            : famMethod === 'ASSISTANT'
                                                                ? (t('guided.pricing.badgeAssistant') || 'IA')
                                                                : (t('guided.pricing.badgeManual') || 'Manual')}
                                                    </span>
                                                )}
                                            </button>
                                        );
                                    })}
                                </div>

                                <button
                                    type="button"
                                    onClick={() => setStage('PRODUCTS')}
                                    className="text-xs font-bold text-[#dc0000] hover:text-[#b50000] underline underline-offset-4 cursor-pointer"
                                >
                                    {t('guided.pricing.changeProducts') || 'Cambiar productos'}
                                </button>
                            </div>
                            )}

                            {!printerNodeId && (
                                <div role="alert" className="p-4 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-300 dark:border-amber-800 text-amber-900 dark:text-amber-200 text-xs font-medium flex items-start justify-between gap-3">
                                    <div className="flex items-start gap-2.5">
                                        <AlertCircle size={18} className="text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                                        <div className="space-y-1">
                                            <div className="font-bold">
                                                {t('guided.pricing.prerequisiteNodeRequired') || 'Se requiere un nodo de impresión configurado para calibrar tarifas.'}
                                            </div>
                                            <p className="text-[11px] text-amber-800 dark:text-amber-300">
                                                Una sede o planta física no sustituye a una máquina o nodo de impresión. Configura tu maquinaria en la consola avanzada para habilitar el cálculo inverso.
                                            </p>
                                        </div>
                                    </div>
                                    <button
                                        type="button"
                                        onClick={() => onOpenFullSetup('MACHINES')}
                                        className="px-3 py-1.5 bg-amber-600 hover:bg-amber-700 text-white font-bold rounded-lg text-xs shrink-0 transition-colors cursor-pointer"
                                    >
                                        {t('guided.pricing.prerequisiteNodeLink') || 'Configurar maquinaria y nodos'}
                                    </button>
                                </div>
                            )}

                            {pricingFetchError && (
                                <div role="alert" className="p-4 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-300 dark:border-amber-800 text-amber-900 dark:text-amber-200 text-xs font-medium flex items-start justify-between gap-3">
                                    <div className="flex items-start gap-2.5">
                                        <AlertCircle size={18} className="text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                                        <div className="space-y-1">
                                            <div className="font-bold">
                                                Estado de precios no verificable
                                            </div>
                                            <p className="text-[11px] text-amber-800 dark:text-amber-300">
                                                No se pudieron recuperar las revisiones o sesiones de calibración desde el servidor ({pricingFetchError}). La etapa de precios no puede certificarse hasta que se verifique la conexión con el servidor.
                                            </p>
                                        </div>
                                    </div>
                                    <button
                                        type="button"
                                        onClick={() => fetchServerState(tenantId, false)}
                                        className="px-3 py-1.5 bg-amber-600 hover:bg-amber-700 text-white font-bold rounded-lg text-xs shrink-0 transition-colors cursor-pointer"
                                    >
                                        Reintentar consulta
                                    </button>
                                </div>
                            )}

                            {/* ── 3-Method Cards Chooser (Shown BEFORE opening any tool) ── */}
                            {!activeMethod ? (
                                <div className="space-y-6">
                                    <p className="text-sm text-zinc-600 dark:text-zinc-400">
                                        {t('guided.pricing.methodsSubtitle') || 'Selecciona el método que mejor se adapte a tu taller. Puedes aplicar métodos distintos a familias distintas sin perder el trabajo previo.'}
                                    </p>

                                    <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
                                        {/* Method 1: Plantilla */}
                                        <div className="p-6 rounded-3xl bg-white dark:bg-[#18181b] border-2 border-zinc-200 dark:border-zinc-800 hover:border-zinc-300 dark:hover:border-zinc-700 transition-all flex flex-col justify-between shadow-2xs space-y-4">
                                            <div className="space-y-3">
                                                <div className="flex items-center justify-between">
                                                    <div className="p-3 rounded-2xl bg-zinc-100 dark:bg-zinc-800 text-zinc-800 dark:text-zinc-200">
                                                        <FileSpreadsheet size={24} />
                                                    </div>
                                                    <span className="text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-full bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-400">
                                                        {t('guided.pricing.methodTemplateBadge') || 'Configuración rápida'}
                                                    </span>
                                                </div>

                                                <h3 className="text-base font-extrabold text-zinc-900 dark:text-zinc-100">
                                                    {t('guided.pricing.methodTemplateTitle') || '1. Partir de una plantilla'}
                                                </h3>

                                                <div className="space-y-2 text-xs text-zinc-600 dark:text-zinc-400 leading-relaxed">
                                                    <p>
                                                        <strong className="text-zinc-800 dark:text-zinc-200">{t('guided.pricing.methodTemplateWhatIs') || 'Qué es:'}</strong> {t('guided.pricing.methodTemplateWhatIsDesc') || 'Cuadros de tarifas industriales prellenados con medias de mercado de referencia.'}
                                                    </p>
                                                    <p>
                                                        <strong className="text-zinc-800 dark:text-zinc-200">{t('guided.pricing.methodTemplateForWhom') || 'Para quién:'}</strong> {t('guided.pricing.methodTemplateForWhomDesc') || 'Imprentas que arrancan sin presupuesto a mano y quieren empezar a cotizar de inmediato.'}
                                                    </p>
                                                    <p>
                                                        <strong className="text-zinc-800 dark:text-zinc-200">{t('guided.pricing.methodTemplateInits') || 'Qué inicializa:'}</strong> {t('guided.pricing.methodTemplateInitsDesc') || 'Puestas en máquina fijas, costes de tirada y recargos base.'}
                                                    </p>
                                                    <p>
                                                        <strong className="text-zinc-800 dark:text-zinc-200">{t('guided.pricing.methodTemplateReview') || 'Qué debes revisar:'}</strong> {t('guided.pricing.methodTemplateReviewDesc') || 'Márgenes comerciales, compra real de papel y portes.'}
                                                    </p>
                                                </div>
                                            </div>

                                            <button
                                                type="button"
                                                onClick={() => handleSelectMethod('TEMPLATE')}
                                                className="w-full py-3 px-4 rounded-2xl bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 font-bold text-xs hover:opacity-90 transition-all flex items-center justify-center gap-2 cursor-pointer shadow-xs"
                                            >
                                                <span>{t('guided.pricing.methodTemplateBtn') || 'Usar plantilla base'}</span>
                                                <ArrowRight size={14} />
                                            </button>
                                        </div>

                                        {/* Method 2: Asistente IA (Recomendado) */}
                                        <div className="p-6 rounded-3xl bg-white dark:bg-[#18181b] border-2 border-[#dc0000] ring-4 ring-[#dc0000]/10 transition-all flex flex-col justify-between shadow-xs space-y-4 relative">
                                            <div className="space-y-3">
                                                <div className="flex items-center justify-between">
                                                    <div className="p-3 rounded-2xl bg-red-50 dark:bg-red-950/40 text-[#dc0000]">
                                                        <Bot size={24} />
                                                    </div>
                                                    <span className="text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-full bg-red-50 dark:bg-red-950/40 text-[#dc0000]">
                                                        {t('guided.pricing.methodAiBadge') || 'Recomendado'}
                                                    </span>
                                                </div>

                                                <h3 className="text-base font-extrabold text-zinc-900 dark:text-zinc-100">
                                                    {t('guided.pricing.methodAiTitle') || '2. Asistente IA de calibración'}
                                                </h3>

                                                <div className="space-y-2 text-xs text-zinc-600 dark:text-zinc-400 leading-relaxed">
                                                    <p>
                                                        <strong className="text-zinc-800 dark:text-zinc-200">{t('guided.pricing.methodAiWhatIs') || 'Qué es:'}</strong> {t('guided.pricing.methodAiWhatIsDesc') || 'Ingesta inteligente que lee presupuestos reales en PDF para calibrar las fórmulas de tus máquinas.'}
                                                    </p>
                                                    <p>
                                                        <strong className="text-zinc-800 dark:text-zinc-200">{t('guided.pricing.methodAiProvides') || 'Qué aportas:'}</strong> {t('guided.pricing.methodAiProvidesDesc') || 'Un PDF con cantidades, páginas, papel y portes desglosados (o entrada manual línea a línea).'}
                                                    </p>
                                                    <p>
                                                        <strong className="text-zinc-800 dark:text-zinc-200">{t('guided.pricing.methodAiExtracts') || 'Qué extrae:'}</strong> {t('guided.pricing.methodAiExtractsDesc') || 'Especificaciones, escalados de tirada y costes de fabricación.'}
                                                    </p>
                                                    <p>
                                                        <strong className="text-zinc-800 dark:text-zinc-200">{t('guided.pricing.methodAiReview') || 'Qué revisas:'}</strong> {t('guided.pricing.methodAiReviewDesc') || 'Comparas el cálculo del motor con tu oferta original y confirmas la calibración.'}
                                                    </p>
                                                </div>
                                            </div>

                                            <button
                                                type="button"
                                                onClick={() => handleSelectMethod('ASSISTANT')}
                                                className="w-full py-3 px-4 rounded-2xl bg-[#dc0000] hover:bg-[#b50000] text-white font-bold text-xs shadow-xs hover:shadow transition-all flex items-center justify-center gap-2 cursor-pointer"
                                            >
                                                <span>{t('guided.pricing.methodAiBtn') || 'Usar asistente de calibración'}</span>
                                                <ArrowRight size={14} />
                                            </button>
                                        </div>

                                        {/* Method 3: Configuración manual de tarifas */}
                                        <div className="p-6 rounded-3xl bg-white dark:bg-[#18181b] border-2 border-zinc-200 dark:border-zinc-800 hover:border-zinc-300 dark:hover:border-zinc-700 transition-all flex flex-col justify-between shadow-2xs space-y-4">
                                            <div className="space-y-3">
                                                <div className="flex items-center justify-between">
                                                    <div className="p-3 rounded-2xl bg-zinc-100 dark:bg-zinc-800 text-zinc-800 dark:text-zinc-200">
                                                        <Wrench size={24} />
                                                    </div>
                                                    <span className="text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-full bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-400">
                                                        {t('guided.pricing.methodManualBadge') || 'Control técnico total'}
                                                    </span>
                                                </div>

                                                <h3 className="text-base font-extrabold text-zinc-900 dark:text-zinc-100">
                                                    {t('guided.pricing.methodManualTitle') || '3. Tarifas manuales'}
                                                </h3>

                                                <div className="space-y-2 text-xs text-zinc-600 dark:text-zinc-400 leading-relaxed">
                                                    <p>
                                                        <strong className="text-zinc-800 dark:text-zinc-200">{t('guided.pricing.methodManualWhatIs') || 'Qué es:'}</strong> {t('guided.pricing.methodManualWhatIsDesc') || 'Edición directa de las matrices industriales: clic, pliego, encuadernación y coste/kg.'}
                                                    </p>
                                                    <p>
                                                        <strong className="text-zinc-800 dark:text-zinc-200">{t('guided.pricing.methodManualForWhom') || 'Para quién:'}</strong> {t('guided.pricing.methodManualForWhomDesc') || 'Presupuestadores y jefes de taller con matrices de costes ya calculadas.'}
                                                    </p>
                                                    <p>
                                                        <strong className="text-zinc-800 dark:text-zinc-200">{t('guided.pricing.methodManualRequires') || 'Qué información requiere:'}</strong> {t('guided.pricing.methodManualRequiresDesc') || 'Plancha, puesta a punto, tiro por millar y mermas.'}
                                                    </p>
                                                    <p>
                                                        <strong className="text-zinc-800 dark:text-zinc-200">{t('guided.pricing.methodManualDiff') || 'Diferencia clave:'}</strong> {t('guided.pricing.methodManualDiffDesc') || 'Introducir tarifas directamente no requiere ningún presupuesto de referencia.'}
                                                    </p>
                                                </div>
                                            </div>

                                            <button
                                                type="button"
                                                onClick={() => handleSelectMethod('MANUAL')}
                                                className="w-full py-3 px-4 rounded-2xl bg-zinc-100 dark:bg-zinc-800 hover:bg-zinc-200 dark:hover:bg-zinc-700 text-zinc-900 dark:text-zinc-100 font-bold text-xs transition-all flex items-center justify-center gap-2 cursor-pointer border border-zinc-200 dark:border-zinc-700"
                                            >
                                                <span>{t('guided.pricing.methodManualBtn') || 'Configurar tarifas manualmente'}</span>
                                                <ArrowRight size={14} />
                                            </button>
                                        </div>
                                    </div>
                                </div>
                            ) : activeMethod === 'ASSISTANT' ? (
                                /* Assistant Flow: SimplifiedOnboardingJourney (with PDF and manual quote entry) */
                                <SimplifiedOnboardingJourney
                                    printerNodeId={printerNodeId}
                                    printerNodeName={printerNodeName}
                                    initialStep={2}
                                    isGuidedMode={true}
                                    targetFamilyId={effectiveActiveFamilyId}
                                    initialPricingDrafts={draft.pricingContinuity}
                                    onPricingContinuityChange={handlePricingContinuityChange}
                                    onCompleted={async () => {
                                        const famId = effectiveActiveFamilyId;
                                        const res = await fetchServerState(tenantId, false);
                                        if (!res || !res.ok || !res.pricingOk) {
                                            return;
                                        }
                                        const isFamilyConfirmed = Boolean(res.pricingContinuity?.[famId]?.calibrationAccepted);
                                        if (!isFamilyConfirmed) {
                                            return;
                                        }
                                        const isStageCComplete = Boolean(res.stageCEval?.isComplete);
                                        updateDraft(prev => ({
                                            ...prev,
                                            pricingContinuity: {
                                                ...prev.pricingContinuity,
                                                [famId]: {
                                                    ...(prev.pricingContinuity?.[famId] || {
                                                        sessionId: null,
                                                        activeRun: null,
                                                        selectedVariantId: null,
                                                        proposedPatch: {},
                                                        entryMode: 'UPLOAD_PDF',
                                                        uploadedFileName: null
                                                    }),
                                                    pricingMethod: 'ASSISTANT',
                                                    calibrationAccepted: true,
                                                    lastSavedTimestamp: Date.now()
                                                }
                                            },
                                            completedStages: {
                                                ...prev.completedStages,
                                                PRICING: isStageCComplete
                                            },
                                            currentStage: isStageCComplete ? 'REVIEW' : 'PRICING'
                                        }));
                                    }}
                                    onOpenAdvanced={() => onOpenFullSetup('PRICING')}
                                    onFamiliesStateChange={handleFamiliesStateChange}
                                />
                            ) : activeMethod === 'TEMPLATE' ? (
                                /* Template Flow: Direct baseline application */
                                <div className="p-6 sm:p-8 rounded-3xl bg-white dark:bg-[#18181b] border border-zinc-200 dark:border-zinc-800 space-y-6">
                                    <div className="space-y-2">
                                        <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300 text-xs font-bold">
                                            <FileSpreadsheet size={14} />
                                            <span>Plantilla Base Editorial</span>
                                        </div>
                                        <h3 className="text-xl font-black text-zinc-900 dark:text-zinc-100">
                                            Valores iniciales aplicados a {t(families[effectiveActiveFamilyId]?.titleKey || effectiveActiveFamilyId)}
                                        </h3>
                                        <p className="text-xs text-zinc-500 dark:text-zinc-400 max-w-xl">
                                            Hemos preparado las tarifas estándar basadas en medias de mercado para esta familia. Puedes revisarlas en la consola de tarifas o confirmar para continuar a la revisión final.
                                        </p>
                                    </div>

                                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 text-xs">
                                        <div className="p-4 rounded-2xl bg-zinc-50 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 space-y-1">
                                            <div className="text-zinc-500 font-semibold">Impresión interior B/N</div>
                                            <div className="text-base font-black text-zinc-900 dark:text-zinc-100">
                                                {SUGGESTED_RATES_METADATA.interior_pp_bw?.value || 0.00635} €/pág
                                            </div>
                                        </div>
                                        <div className="p-4 rounded-2xl bg-zinc-50 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 space-y-1">
                                            <div className="text-zinc-500 font-semibold">Impresión interior Color</div>
                                            <div className="text-base font-black text-zinc-900 dark:text-zinc-100">
                                                {SUGGESTED_RATES_METADATA.interior_pp_color?.value || 0.01878} €/pág
                                            </div>
                                        </div>
                                        <div className="p-4 rounded-2xl bg-zinc-50 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 space-y-1">
                                            <div className="text-zinc-500 font-semibold">Puesta en máquina</div>
                                            <div className="text-base font-black text-zinc-900 dark:text-zinc-100">
                                                {SUGGESTED_RATES_METADATA.interior_11_fixed?.value || 80.31} {t('guided.pricing.fixedSuffix')}
                                            </div>
                                        </div>
                                    </div>

                                    {templateSaveError && (
                                        <div role="alert" className="p-4 rounded-2xl bg-red-50 dark:bg-red-950/40 border border-red-300 dark:border-red-800 text-red-900 dark:text-red-200 text-xs flex items-start justify-between gap-3">
                                            <div className="flex items-start gap-2.5">
                                                <AlertCircle size={18} className="text-red-600 dark:text-red-400 shrink-0 mt-0.5" />
                                                <div className="space-y-1">
                                                    <div className="font-bold">{t('guided.pricing.templateSaveErrorTitle')}</div>
                                                    <p className="text-[11px] text-red-800 dark:text-red-300">{templateSaveError}</p>
                                                </div>
                                            </div>
                                            <button
                                                type="button"
                                                onClick={() => setTemplateSaveError(null)}
                                                className="px-3 py-1 bg-red-600 hover:bg-red-700 text-white font-bold rounded-lg text-[11px] shrink-0 transition-colors cursor-pointer"
                                            >
                                                {t('guided.pricing.retryBtn')}
                                            </button>
                                        </div>
                                    )}

                                    {templatePendingVerification && (
                                        <div role="alert" className="p-4 rounded-2xl bg-amber-50 dark:bg-amber-950/40 border border-amber-300 dark:border-amber-800 text-amber-900 dark:text-amber-200 text-xs flex items-start justify-between gap-3">
                                            <div className="flex items-start gap-2.5">
                                                <AlertCircle size={18} className="text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                                                <div className="space-y-1">
                                                    <div className="font-bold">{t('guided.pricing.templatePendingVerification')}</div>
                                                    <p className="text-[11px] text-amber-800 dark:text-amber-300">
                                                        {t('guided.pricing.templatePendingDesc')}
                                                    </p>
                                                </div>
                                            </div>
                                            <button
                                                type="button"
                                                disabled={isRefreshingReadiness}
                                                onClick={async () => {
                                                    const famId = effectiveActiveFamilyId;
                                                    const res = await fetchServerState(tenantId, false);
                                                    if (res && res.ok && res.pricingOk) {
                                                        const isConfirmedOnServer = Boolean(res.pricingContinuity?.[famId]?.templateSaved);
                                                        if (isConfirmedOnServer) {
                                                            setTemplatePendingVerification(false);
                                                            setTemplateSaveError(null);
                                                            updateDraft(prev => ({
                                                                ...prev,
                                                                pricingContinuity: {
                                                                    ...prev.pricingContinuity,
                                                                    [famId]: {
                                                                        ...(prev.pricingContinuity?.[famId] || {
                                                                            sessionId: null,
                                                                            activeRun: null,
                                                                            selectedVariantId: null,
                                                                            proposedPatch: {},
                                                                            entryMode: 'UPLOAD_PDF',
                                                                            uploadedFileName: null
                                                                        }),
                                                                        pricingMethod: 'TEMPLATE',
                                                                        templateSaved: true,
                                                                        lastSavedTimestamp: Date.now()
                                                                    }
                                                                },
                                                                completedStages: {
                                                                    ...prev.completedStages,
                                                                    PRICING: Boolean(res.stageCEval?.isComplete)
                                                                },
                                                                currentStage: res.stageCEval?.isComplete ? 'REVIEW' : 'PRICING'
                                                             }));
                                                        }
                                                    }
                                                }}
                                                className="px-3 py-1 bg-amber-600 hover:bg-amber-700 text-white font-bold rounded-lg text-[11px] shrink-0 transition-colors cursor-pointer"
                                            >
                                                {t('guided.pricing.templateReverifyBtn')}
                                            </button>
                                        </div>
                                    )}

                                    <div className="flex items-center justify-between pt-4 border-t border-zinc-100 dark:border-zinc-800">
                                        <button
                                            type="button"
                                            onClick={handleClearMethod}
                                            className="px-4 py-2.5 rounded-xl border border-zinc-200 dark:border-zinc-700 text-xs font-bold text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors cursor-pointer"
                                        >
                                            {t('guided.pricing.changeMethod') || 'Cambiar método'}
                                        </button>
                                        <button
                                            type="button"
                                            disabled={isSavingTemplate}
                                            onClick={async () => {
                                                const famId = effectiveActiveFamilyId;
                                                const token = getAuthToken();
                                                setTemplateSaveError(null);
                                                setTemplatePendingVerification(false);
                                                setIsSavingTemplate(true);

                                                try {
                                                    // Invariant: Do not mark templateSaved or advance if printerNodeId or token is missing
                                                    if (!printerNodeId || !token) {
                                                        throw new Error(t('guided.pricing.errMissingNodeOrSession'));
                                                    }

                                                    const getRes = await fetch(`/api/printhouse/onboarding/pricing/industrial?nodeId=${encodeURIComponent(printerNodeId)}`, {
                                                        headers: { 'Authorization': `Bearer ${token}` }
                                                    });
                                                    if (!getRes.ok) {
                                                        let getErrJson: any = null;
                                                        try { getErrJson = await getRes.json(); } catch (_) {}
                                                        throw new Error(getErrJson?.error?.message || getErrJson?.message || `${t('guided.pricing.errFetchBaseRates')} (HTTP ${getRes.status}).`);
                                                    }

                                                    const getData = await getRes.json();
                                                    const currentChecksum = getData?.data?.baselineChecksum;
                                                    if (!currentChecksum) {
                                                        throw new Error(t('guided.pricing.errMissingChecksum'));
                                                    }

                                                    const hydratedRates = getInitialHydratedRates(getData?.data?.rates);
                                                    const putRes = await fetch('/api/printhouse/onboarding/pricing/industrial', {
                                                        method: 'PUT',
                                                        headers: {
                                                            'Content-Type': 'application/json',
                                                            'Authorization': `Bearer ${token}`
                                                        },
                                                        body: JSON.stringify({
                                                            nodeId: printerNodeId,
                                                            rates: hydratedRates,
                                                            expected_baseline_checksum: currentChecksum,
                                                            pricingMethod: 'TEMPLATE',
                                                            productFamily: famId
                                                        })
                                                    });

                                                    if (!putRes.ok) {
                                                        let putErrJson: any = null;
                                                        try { putErrJson = await putRes.json(); } catch (_) {}
                                                        const msg = putErrJson?.error?.message || putErrJson?.message || (putRes.status === 409 ? t('guided.pricing.errConcurrencyConflict') : `${t('guided.pricing.errSaveServerRates')} (HTTP ${putRes.status}).`);
                                                        throw new Error(msg);
                                                    }

                                                    const putJson = await putRes.json().catch(() => ({}));
                                                    if (putJson && putJson.ok === false) {
                                                        throw new Error(putJson.error?.message || putJson.message || t('guided.pricing.errServerRejectedTemplate'));
                                                    }

                                                    // Fetch fresh server state to derive verifiable confirmation from server revision
                                                    const refreshRes = await fetchServerState(tenantId, false);

                                                    if (!refreshRes || !refreshRes.ok || !refreshRes.pricingOk) {
                                                        // Subsequent query failed after successful PUT:
                                                        // Do NOT confirm family, do NOT mark PRICING: true, do NOT advance to REVIEW
                                                        setTemplatePendingVerification(true);
                                                        return;
                                                    }

                                                    // Server query succeeded: check if the saved revision for this family is present
                                                    const isFamilyConfirmed = Boolean(refreshRes.pricingContinuity?.[famId]?.templateSaved);
                                                    if (!isFamilyConfirmed) {
                                                        // Saved PUT did not yield a recognized saved revision for this family
                                                        setTemplatePendingVerification(true);
                                                        return;
                                                    }

                                                    // Family verified from server revision: derive Stage C completion across all enabled families
                                                    const isStageCComplete = Boolean(refreshRes.stageCEval?.isComplete);

                                                    updateDraft(prev => ({
                                                        ...prev,
                                                        pricingContinuity: {
                                                            ...prev.pricingContinuity,
                                                            [famId]: {
                                                                ...(prev.pricingContinuity?.[famId] || {
                                                                    sessionId: null,
                                                                    activeRun: null,
                                                                    selectedVariantId: null,
                                                                    proposedPatch: {},
                                                                    entryMode: 'UPLOAD_PDF',
                                                                    uploadedFileName: null
                                                                }),
                                                                pricingMethod: 'TEMPLATE',
                                                                templateSaved: true,
                                                                lastSavedTimestamp: Date.now()
                                                            }
                                                        },
                                                        completedStages: {
                                                            ...prev.completedStages,
                                                            PRICING: isStageCComplete
                                                        },
                                                        currentStage: isStageCComplete ? 'REVIEW' : 'PRICING'
                                                    }));
                                                } catch (e: any) {
                                                    setTemplateSaveError(e.message || t('guided.pricing.errPersistTemplate'));
                                                } finally {
                                                    setIsSavingTemplate(false);
                                                }
                                            }}
                                            className={`px-6 py-2.5 rounded-xl bg-[#dc0000] hover:bg-[#b50000] text-white text-xs font-bold transition-all shadow-xs flex items-center gap-2 cursor-pointer ${
                                                isSavingTemplate ? 'opacity-60 cursor-not-allowed' : ''
                                            }`}
                                        >
                                            <span>{isSavingTemplate ? t('guided.pricing.savingBtn') : t('guided.pricing.saveTemplateAndContinue')}</span>
                                            <ArrowRight size={14} />
                                        </button>
                                    </div>
                                </div>
                            ) : (
                                /* Manual Rates Flow: Direct matrix editor */
                                <div className="space-y-4">
                                    <div className="flex items-center justify-between p-4 rounded-2xl bg-white dark:bg-[#18181b] border border-zinc-200 dark:border-zinc-800">
                                        <div>
                                            <div className="text-xs font-bold text-[#dc0000]">{t('guided.pricing.manualModeLabel')}</div>
                                            <div className="text-sm font-bold text-zinc-900 dark:text-zinc-100">
                                                {t('guided.pricing.editingMatrixFor')} {t(families[effectiveActiveFamilyId]?.titleKey || effectiveActiveFamilyId)}
                                            </div>
                                        </div>
                                        <button
                                            type="button"
                                            onClick={handleClearMethod}
                                            className="px-3.5 py-1.5 rounded-xl border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 text-xs font-bold transition-colors cursor-pointer text-zinc-700 dark:text-zinc-300"
                                        >
                                            {t('guided.pricing.changeMethod') || 'Cambiar método'}
                                        </button>
                                    </div>

                                    <CanonicalIndustrialPricingEditor
                                        mode="ONBOARDING"
                                        initialNodeData={printerNodeId ? { id: printerNodeId, name: printerNodeName } : undefined}
                                        onSave={async (payload: any) => {
                                            const famId = effectiveActiveFamilyId;
                                            const token = getAuthToken();
                                            const targetNodeId = printerNodeId || payload?.id || payload?.nodeId;

                                            if (!targetNodeId || !token) {
                                                throw new Error(t('guided.pricing.errMissingNodeOrSession'));
                                            }

                                            const fullPayload = {
                                                ...payload,
                                                nodeId: targetNodeId,
                                                pricingMethod: 'MANUAL',
                                                productFamily: famId
                                            };
                                            const res = await fetch('/api/printhouse/onboarding/pricing/industrial', {
                                                method: 'PUT',
                                                headers: {
                                                    'Content-Type': 'application/json',
                                                    'Authorization': `Bearer ${token}`
                                                },
                                                body: JSON.stringify(fullPayload)
                                            });
                                            if (!res.ok) {
                                                let errJson: any = null;
                                                try { errJson = await res.json(); } catch (_) {}
                                                const err: any = new Error(errJson?.error?.message || errJson?.message || t('guided.pricing.errSaveIndustrialRates'));
                                                err.code = res.status === 409 ? 'STALE_BASELINE_CONFLICT' : 'SAVE_ERROR';
                                                err.status = res.status;
                                                throw err;
                                            }

                                            // Authoritative server verification: query server state to confirm persisted rates
                                            const refreshRes = await fetchServerState(tenantId, false);
                                            if (!refreshRes || !refreshRes.ok || !refreshRes.pricingOk) {
                                                throw new Error(t('guided.pricing.errUnverifiedRates'));
                                            }

                                            const isFamilyConfirmed = Boolean(refreshRes.pricingContinuity?.[famId]?.manualRatesSaved);
                                            if (!isFamilyConfirmed) {
                                                throw new Error('El servidor no devolvió la confirmación de tarifas guardadas para esta familia.');
                                            }

                                            // Derive Stage C completion across all enabled families
                                            const isStageCComplete = Boolean(refreshRes.stageCEval?.isComplete);

                                            updateDraft(prev => ({
                                                ...prev,
                                                pricingContinuity: {
                                                    ...prev.pricingContinuity,
                                                    [famId]: {
                                                        ...(prev.pricingContinuity?.[famId] || {
                                                            sessionId: null,
                                                            activeRun: null,
                                                            selectedVariantId: null,
                                                            proposedPatch: {},
                                                            entryMode: 'UPLOAD_PDF',
                                                            uploadedFileName: null
                                                        }),
                                                        pricingMethod: 'MANUAL',
                                                        manualRatesSaved: true,
                                                        lastSavedTimestamp: Date.now()
                                                    }
                                                },
                                                completedStages: {
                                                    ...prev.completedStages,
                                                    PRICING: isStageCComplete
                                                },
                                                currentStage: isStageCComplete ? 'REVIEW' : 'PRICING'
                                            }));
                                        }}
                                    />
                                </div>
                            )}
                        </div>
                    );
                })()}


                {/* ── STAGE D: Revisar y continuar ── */}
                {draft.currentStage === 'REVIEW' && (
                    <GuidedStepReview
                        company={draft.company}
                        families={families}
                        enabledFamilies={draft.enabledFamilies}
                        pricingContinuity={draft.pricingContinuity}
                        readinessData={serverData?.readiness}
                        isRefreshingReadiness={isRefreshingReadiness}
                        refreshError={readinessError}
                        onBackToPricing={() => setStage('PRICING')}
                        onOpenFullSetup={onOpenFullSetup}
                        onRefreshReadiness={() => fetchServerState()}
                        onGoToCompanyField={(field) => {
                            setCompanyFocusField(field);
                            setStage('COMPANY');
                        }}
                        onGoToFamilyPricing={(familyId) => {
                            const existingDraft = draft.pricingContinuity?.[familyId];
                            if (existingDraft && !existingDraft.pricingMethod && (existingDraft.offer?.runs?.length || existingDraft.uploadedFileName || existingDraft.sessionId)) {
                                updateDraft(prev => ({
                                    ...prev,
                                    pricingContinuity: {
                                        ...prev.pricingContinuity,
                                        [familyId]: {
                                            ...prev.pricingContinuity?.[familyId]!,
                                            pricingMethod: 'ASSISTANT',
                                            step: existingDraft.offer?.runs?.length ? 3 : (existingDraft.step || 2)
                                        }
                                    }
                                }));
                            }
                            handleSelectActiveFamily(familyId);
                            setStage('PRICING');
                        }}
                        onAutoCompleteBaseRatesFromCalibrated={async () => {
                            const token = getAuthToken();
                            if (!printerNodeId || !token) {
                                return { ok: false, message: t('guided.pricing.prerequisiteNodeRequired') || 'Falta el nodo de impresión o la sesión ha expirado.' };
                            }
                            const pendingFids = enabledFamilyIds.filter(fid => {
                                const cont = draft.pricingContinuity?.[fid];
                                return !(cont?.calibrationAccepted || (cont?.pricingMethod === 'TEMPLATE' && cont?.templateSaved) || (cont?.pricingMethod === 'MANUAL' && cont?.manualRatesSaved));
                            });
                            const targetFids: ProductFamilyId[] = pendingFids.length > 0 ? pendingFids : [enabledFamilyIds[0] || 'SOFTCOVER'];

                            for (const famId of targetFids) {
                                const getRes = await fetch(`/api/printhouse/onboarding/pricing/industrial?nodeId=${encodeURIComponent(printerNodeId)}`, {
                                    headers: { 'Authorization': `Bearer ${token}` }
                                });
                                if (!getRes.ok) {
                                    return { ok: false, message: `HTTP ${getRes.status}` };
                                }
                                const getData = await getRes.json();
                                const currentChecksum = getData?.data?.baselineChecksum;
                                if (!currentChecksum) {
                                    return { ok: false, message: 'Checksum de referencia no disponible.' };
                                }
                                const hydratedRates = getInitialHydratedRates(getData?.data?.rates);
                                const putRes = await fetch('/api/printhouse/onboarding/pricing/industrial', {
                                    method: 'PUT',
                                    headers: {
                                        'Content-Type': 'application/json',
                                        'Authorization': `Bearer ${token}`
                                    },
                                    body: JSON.stringify({
                                        nodeId: printerNodeId,
                                        rates: hydratedRates,
                                        expected_baseline_checksum: currentChecksum,
                                        pricingMethod: 'TEMPLATE',
                                        productFamily: famId
                                    })
                                });
                                if (!putRes.ok) {
                                    return { ok: false, message: `HTTP ${putRes.status}` };
                                }
                                updateDraft(prev => ({
                                    ...prev,
                                    pricingContinuity: {
                                        ...prev.pricingContinuity,
                                        [famId]: {
                                            ...(prev.pricingContinuity?.[famId] || {
                                                sessionId: null,
                                                activeRun: null,
                                                selectedVariantId: null,
                                                proposedPatch: {},
                                                entryMode: 'UPLOAD_PDF',
                                                uploadedFileName: null
                                            }),
                                            pricingMethod: 'TEMPLATE',
                                            templateSaved: true,
                                            lastSavedTimestamp: Date.now()
                                        }
                                    }
                                }));
                            }
                            await fetchServerState(tenantId, false);
                            return { ok: true, message: t('guided.review.autoBaseRatesSuccess') || 'Tarifas base del taller consolidadas y guardadas correctamente.' };
                        }}
                        onActivateCalibratedOnly={() => {
                            const calibratedIds = enabledFamilyIds.filter(
                                fid => families[fid]?.status === 'DATA_VALIDATED' || Boolean(draft.pricingContinuity?.[fid]?.calibrationAccepted)
                            );
                            if (calibratedIds.length === 0) return;
                            const nextEnabled: Record<ProductFamilyId, boolean> = {
                                HARDCOVER: calibratedIds.includes('HARDCOVER'),
                                SOFTCOVER: calibratedIds.includes('SOFTCOVER'),
                                WIRE_O: calibratedIds.includes('WIRE_O'),
                                SADDLE_STITCH: calibratedIds.includes('SADDLE_STITCH')
                            };
                            updateDraft(prev => ({
                                ...prev,
                                enabledFamilies: nextEnabled,
                                activeFamilyId: calibratedIds[0]
                            }));
                        }}
                    />
                )}
            </main>
        </div>
    );
};
