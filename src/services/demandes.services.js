
const prisma = require("../config/prisma");
const { randomUUID: uuidv4 } = require("crypto");
const notifications = require("./notifications.services");
const realtime = require("../realtime");
const firma = require("./firma.services");
const signatureSessions = require("./signatureSessions.services");
const signaturePdfTemplate = require("./signaturePdfTemplate");
const validationService = require("./validation.services");
const P = require("../constants/permissions");
const { delegationScopeCoversAgent } = require("../utils/delegationScope.utils");
const {
  normalizePermissionCode,
  getScopesForPermissionFromUser,
  buildOrgScopeWhere,
  defaultScopesFromAgent,
  expandRoles,
} = require("../utils/permissionScopes");
const {
  findReturnStep,
  resolveDirectionDirectorAgent,
  resolveReturnTarget,
} = require("../utils/returnWorkflow");

function withStatusCode(err, statusCode) {
  err.statusCode = statusCode;
  return err;
}

function getUserIdFromToken(user) {
  const userId = user?.userId ?? user?.id;
  return userId != null ? Number(userId) : null;
}

function isAdminUser({ tokenRoles = [], agentRoleName }) {
  if (Array.isArray(tokenRoles) && tokenRoles.includes("ADMIN")) return true;
  return String(agentRoleName || "").toUpperCase() === "ADMIN";
}

async function getDemandeurUserId(demandeId) {
  const row = await prisma.demandes_paiement.findUnique({
    where: { id: Number(demandeId) },
    select: {
      demandeur_id: true,
      agents_demandes_paiement_demandeur_idToagents: { select: { user_id: true } },
    },
  });

  const linkedUserId = row?.agents_demandes_paiement_demandeur_idToagents?.user_id;
  if (linkedUserId != null) return Number(linkedUserId);
  return null;
}

async function getAgentFromUser(user) {
  const userId = user?.userId || user?.id;
  if (!userId) throw new Error("Token invalide: userId manquant");

  const agent = await prisma.agents.findFirst({
    where: { user_id: Number(userId), deleted_at: null },
    include: { roles: true, users: { include: { user_roles: { include: { roles: true } } } } },
  });

  if (!agent) throw new Error("Agent introuvable pour cet utilisateur");
  if (!agent.roles?.name) throw new Error("Role agent introuvable (agent.role_id non defini)");
  return agent;
}

function toPositiveInt(value) {
  if (value == null || value === "") return null;
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function getRequestedDemandeurId(payload = {}) {
  return toPositiveInt(
    payload.demandeur_id ??
      payload.demandeurId ??
      payload.create_for_agent_id ??
      payload.createForAgentId
  );
}

async function getTargetAgentForDemande(agentId) {
  return prisma.agents.findFirst({
    where: {
      id: Number(agentId),
      deleted_at: null,
      users: { is_active: true, deleted_at: null },
    },
    include: { roles: true, users: { include: { user_roles: { include: { roles: true } } } } },
  });
}

async function hasActiveCreateDelegation({ principalId, delegateId, principalAgent }) {
  if (!principalId || !delegateId) return false;
  const now = new Date();
  const delegations = await prisma.delegations.findMany({
    where: {
      principal_id: Number(principalId),
      delegate_id: Number(delegateId),
      is_active: true,
      start_at: { lte: now },
      end_at: { gte: now },
    },
    select: { scope: true },
  });

  return delegations.some((delegation) => delegationScopeCoversAgent(delegation.scope, principalAgent));
}

async function resolveCreateDemandeContext(user, payload = {}) {
  const actorAgent = await getAgentFromUser(user);
  const requestedDemandeurId = getRequestedDemandeurId(payload);
  const targetAgentId = requestedDemandeurId || Number(actorAgent.id);
  const isForAnotherAgent = Number(targetAgentId) !== Number(actorAgent.id);
  const hasCreate = hasPermission(user, P.DEMANDE_CREATE);
  const hasCreateForAgent = hasPermission(user, P.DEMANDE_CREATE_FOR_AGENT);

  if (!isForAnotherAgent && !hasCreate && !hasCreateForAgent) {
    throw withStatusCode(new Error("Creation de demande non autorisee"), 403);
  }

  const demandeurAgent = isForAnotherAgent
    ? await getTargetAgentForDemande(targetAgentId)
    : actorAgent;
  if (!demandeurAgent) {
    throw withStatusCode(new Error("Demandeur cible introuvable ou inactif"), 404);
  }

  if (isForAnotherAgent) {
    const hasDelegation = await hasActiveCreateDelegation({
      principalId: demandeurAgent.id,
      delegateId: actorAgent.id,
      principalAgent: demandeurAgent,
    });

    if (!hasDelegation) {
      throw withStatusCode(
        new Error("Creation pour le compte de cet agent non autorisee: aucune delegation active ne le couvre"),
        403
      );
    }
  }

  const flow = await resolveValidationFlowForAgent(demandeurAgent);
  return {
    actorAgent,
    demandeurAgent,
    flow,
    isForAnotherAgent,
  };
}

async function assertCanEditDemande({ user, demande, action = "Modification", allowDirectorStage = false }) {
  const actorUserId = getUserIdFromToken(user);
  if (!actorUserId) throw withStatusCode(new Error("Unauthorized"), 401);

  const agent = await getAgentFromUser(user);
  const isAdmin = isAdminUser({ tokenRoles: user?.roles, agentRoleName: agent?.roles?.name });
  if (isAdmin) {
    return {
      agent,
      isAdmin: true,
      isOwner: false,
      canEditAsDirector: false,
      canEditAsReturnTarget: false,
    };
  }

  const demandeStatut = String(demande?.statut || "").toLowerCase();
  if (demandeStatut === "a_modifier") {
    const returnWorkflow = await buildReturnWorkflowContext({ user, agent, demande });
    if (returnWorkflow?.active) {
      if (returnWorkflow.can_edit) {
        return {
          agent,
          isAdmin: false,
          isOwner: Number(demande.demandeur_id) === Number(agent.id),
          canEditAsDirector: false,
          canEditAsReturnTarget: true,
          returnWorkflow,
        };
      }
      throw withStatusCode(new Error(`${action} reservee au destinataire du retour`), 403);
    }
  }

  const demandeurUserId = await getDemandeurUserId(demande.id);
  if (demandeurUserId != null) {
    const isOwnerByUserId = Number(demandeurUserId) === Number(actorUserId);
    const isOwnerByAgentId = Number(demande.demandeur_id) === Number(agent.id);
    // demandeur_id est un id AGENT : ne jamais le comparer à un id utilisateur.
    if (isOwnerByUserId || isOwnerByAgentId) {
      return {
        agent,
        isAdmin: false,
        isOwner: true,
        canEditAsDirector: false,
        canEditAsReturnTarget: false,
      };
    }

    if (allowDirectorStage && action === "Modification") {
      const canEditAsDirector = await canEditAtDirectorStage({ user, demande, agent });
      if (canEditAsDirector) {
        return {
          agent,
          isAdmin: false,
          isOwner: false,
          canEditAsDirector: true,
          canEditAsReturnTarget: false,
        };
      }
    }

    throw withStatusCode(new Error(`${action} non autorisee`), 403);
  }

  // Demandeur sans compte utilisateur : seule la comparaison par id AGENT est valable
  // (demandeur_id est un id agent ; le comparer à un id utilisateur ouvrait un IDOR — audit release 2026-11-16, I3).
  const demandeurId = Number(demande.demandeur_id);
  const isOwnerByAgentId = Number.isFinite(demandeurId) && demandeurId === Number(agent.id);
  if (isOwnerByAgentId) {
    return {
      agent,
      isAdmin: false,
      isOwner: true,
      canEditAsDirector: false,
      canEditAsReturnTarget: false,
    };
  }

  if (allowDirectorStage && action === "Modification") {
    const canEditAsDirector = await canEditAtDirectorStage({ user, demande, agent });
    if (canEditAsDirector) {
      return {
        agent,
        isAdmin: false,
        isOwner: false,
        canEditAsDirector: true,
        canEditAsReturnTarget: false,
      };
    }
  }

  throw withStatusCode(new Error(`${action} non autorisee`), 403);
}

function isNumericId(v) {
  return /^[0-9]+$/.test(String(v));
}

function normalizeRoleName(role) {
  return String(role || "").trim().toUpperCase();
}

function delegatedRoleCoversStep(delegationRole, stepRole) {
  const target = normalizeRoleName(stepRole);
  if (!target) return false;
  return expandRoles([delegationRole]).includes(target);
}

async function findCoveringDelegation({ client = prisma, delegateId, principalId = null, stepRole, candidateScopes = ["GLOBAL"] }) {
  const target = normalizeRoleName(stepRole);
  const delegate = Number(delegateId);
  if (!Number.isFinite(delegate) || !target) return null;

  const now = new Date();
  const where = {
    delegate_id: delegate,
    is_active: true,
    start_at: { lte: now },
    end_at: { gte: now },
    OR: [{ scope: null }, { scope: { in: candidateScopes } }],
    ...(principalId != null ? { principal_id: Number(principalId) } : {}),
  };

  const delegations = await client.delegations.findMany({
    where,
    select: { id: true, role_name: true },
  });

  return delegations.find((d) => delegatedRoleCoversStep(d.role_name, target)) || null;
}

function hasRoleNamed({ agent, userRoles = [] }, roleName) {
  const target = normalizeRoleName(roleName);
  if (!target) return false;
  const set = new Set((userRoles || []).map(normalizeRoleName).filter(Boolean));
  const primary = normalizeRoleName(agent?.roles?.name);
  if (primary) set.add(primary);
  const secondary = (agent?.users?.user_roles || [])
    .map((ur) => normalizeRoleName(ur?.roles?.name))
    .filter(Boolean);
  secondary.forEach((r) => set.add(r));
  return set.has(target);
}

function normalizeValidationStopRole(value) {
  if (!value) return null;
  const v = String(value).trim().toUpperCase();
  if (["DAF", "DGA", "DG"].includes(v)) return v;
  return null;
}

const ACHAT_PENDING_STATUTS = new Set(["en_attente_paiement", "paye", "payee"]);
const ACHAT_VISIBLE_STATUTS = new Set([
  ...Array.from(ACHAT_PENDING_STATUTS),
  "achat_effectue",
  "receptionnee",
  "cloture",
  "cloturee",
]);
const ACHAT_ASSIGNMENT_LOCKED_STATUTS = new Set(["achat_effectue", "receptionnee", "cloture", "cloturee"]);
const ACHAT_ALLOWED_TYPES = new Set(["preuve_achat", "facture", "bon_livraison"]);

function isTruthyFlag(value) {
  const v = String(value ?? "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "oui";
}

function normalizeAchatDocType(type) {
  return String(type || "").trim().toLowerCase();
}

function isAllowedAchatDocType(typeDocument) {
  if (!typeDocument) return false;
  if (ACHAT_ALLOWED_TYPES.has(typeDocument)) return true;
  if (typeDocument.startsWith("preuve_achat:")) {
    const details = String(typeDocument).slice("preuve_achat:".length).trim();
    return details.length > 0;
  }
  return false;
}

function normalizeAchatDocTypeList(value) {
  if (value == null) return [];
  const rawList = Array.isArray(value) ? value : [value];
  const out = [];
  for (const raw of rawList) {
    const t = normalizeAchatDocType(raw);
    if (t) out.push(t);
  }
  return out;
}

function isAchatAssignmentLocked(statut) {
  return ACHAT_ASSIGNMENT_LOCKED_STATUTS.has(String(statut || "").trim().toLowerCase());
}

function candidateScopesForDemandeOrg(org) {
  const scopes = ["GLOBAL"];
  if (!org) return scopes;
  if (org.direction_id) scopes.push(`DIRECTION:${Number(org.direction_id)}`);
  if (org.departement_id) scopes.push(`DEPARTEMENT:${Number(org.departement_id)}`);
  if (org.service_id) scopes.push(`SERVICE:${Number(org.service_id)}`);
  return scopes;
}

async function canEditAtDirectorStage({ user, demande, agent }) {
  if (!demande?.id || !agent?.id) return false;

  const pending = await prisma.validation_steps.findFirst({
    where: { demande_id: Number(demande.id), status: "en_attente" },
    orderBy: { level: "asc" },
    select: { role_name: true, validator_id: true },
  });

  if (!pending) return false;
  const pendingRole = normalizeRoleName(pending.role_name);
  if (!pendingRole) return false;
  if (!["DIRECTEUR", "DAF", "DGA", "DG"].includes(pendingRole)) return false;

  const agentId = Number(agent.id);
  if (pending.validator_id && Number(pending.validator_id) === agentId) return true;

  const demandeOrg = {
    direction_id: demande.direction_id ?? null,
    departement_id: demande.departement_id ?? null,
    service_id: demande.service_id ?? null,
  };
  const candidateScopes = candidateScopesForDemandeOrg(demandeOrg);

  if (pending.validator_id) {
    const delegation = await findCoveringDelegation({
      delegateId: agentId,
      principalId: pending.validator_id,
      stepRole: pendingRole,
      candidateScopes,
    });
    if (delegation) return true;
  }

  const roles = userEffectiveRoles(user, agent);
  const isDirector = roles.includes("DIRECTEUR");
  if (pendingRole === "DIRECTEUR" && isDirector && agent.direction_id && demandeOrg.direction_id) {
    if (Number(agent.direction_id) === Number(demandeOrg.direction_id)) return true;
  }

  const delegationAny = await findCoveringDelegation({
    delegateId: agentId,
    stepRole: pendingRole,
    candidateScopes,
  });

  return !!delegationAny;
}

function userEffectiveRoles(user, agent) {
  const tokenRoles = Array.isArray(user?.roles) ? user.roles : [];
  const out = new Set(tokenRoles.map(normalizeRoleName).filter(Boolean));
  if (agent?.roles?.name) out.add(normalizeRoleName(agent.roles.name));
  const secondary = (agent?.users?.user_roles || [])
    .map((ur) => normalizeRoleName(ur?.roles?.name))
    .filter(Boolean);
  secondary.forEach((r) => out.add(r));
  return Array.from(out);
}

function canViewDafValidationFields(user, agent) {
  const roles = userEffectiveRoles(user, agent);
  return hasPermission(user, P.DEMANDE_DAF_FIELDS_VIEW) || hasAnyRole(roles, ["ADMIN", "DAF"]);
}

function getPendingValidationStepFromDemande(demande) {
  const steps = Array.isArray(demande?.validation_steps) ? demande.validation_steps : [];
  return steps
    .filter((step) => String(step?.status || "").toLowerCase() === "en_attente")
    .sort((a, b) => (Number(a?.level) || 0) - (Number(b?.level) || 0))[0] || null;
}

function buildDafValidationSummary(demande) {
  if (!demande) return null;
  const dafStep = (Array.isArray(demande.validation_steps) ? demande.validation_steps : []).find(
    (step) =>
      String(step?.role_name || "").trim().toUpperCase() === "DAF" &&
      (step?.validated_by_id != null || step?.validated_at)
  );
  const dafValidatedBy = dafStep?.agents_validation_steps_validated_by_idToagents || null;
  return {
    motif: demande.motif || null,
    budget_prevu: demande.budget_prevu,
    budget_prevu_reponse: demande.budget_prevu_reponse,
    budget_disponible: demande.budget_disponible,
    budget_disponible_reponse: demande.budget_disponible_reponse,
    paiement_immediat: demande.paiement_immediat,
    paiement_immediat_reponse: demande.paiement_immediat_reponse,
    validation_oci: demande.validation_oci,
    validation_oci_reponse: demande.validation_oci_reponse,
    ligne_budgetaire_id: demande.ligne_budgetaire_id,
    ligne_budgetaire_reponse: demande.ligne_budgetaire_reponse,
    lignes_budgetaires: demande.lignes_budgetaires || null,
    budget_depassement_montant: demande.budget_depassement_montant,
    daf_critere4: demande.daf_critere4,
    daf_controle_commentaires: demande.daf_controle_commentaires || null,
    daf_validated_by_name: dafValidatedBy ? agentDisplayName(dafValidatedBy) : null,
    daf_validated_at: dafStep?.validated_at || null,
  };
}

async function canViewDafSummaryAsPendingDga(demande, user, agent) {
  if (!demande || !agent?.id) return false;
  if (!hasPermission(user, P.VALIDATION_APPROVE)) return false;

  const pending = getPendingValidationStepFromDemande(demande);
  if (normalizeRoleName(pending?.role_name) !== "DGA") return false;

  return canEditAtDirectorStage({ user, demande, agent });
}

async function sanitizeDemandeForViewer(demande, user, agent) {
  if (!demande) return demande;
  if (canViewDafValidationFields(user, agent)) return demande;

  const dafValidationSummary = (await canViewDafSummaryAsPendingDga(demande, user, agent))
    ? buildDafValidationSummary(demande)
    : null;

  return {
    ...demande,
    daf_validation_summary: dafValidationSummary,
    budget_prevu: null,
    budget_prevu_reponse: null,
    budget_disponible: null,
    budget_disponible_reponse: null,
    paiement_immediat: null,
    paiement_immediat_reponse: null,
    validation_oci: null,
    validation_oci_reponse: null,
    ligne_budgetaire_id: null,
    ligne_budgetaire_reponse: null,
    lignes_budgetaires: null,
    ligne_budgetaire_assignee_par_id: null,
    ligne_budgetaire_assignee_at: null,
    agents_demandes_paiement_ligne_budgetaire_assignee_par_idToagents: null,
    budget_depassement_montant: null,
    daf_controle_commentaires: null,
  };
}

async function canActAsReturnTarget({ user, agent, demande, resolution, client = prisma }) {
  if (!agent?.id || !resolution?.targetAgentId) return false;

  const actorAgentId = Number(agent.id);
  const targetAgentId = Number(resolution.targetAgentId);
  if (actorAgentId === targetAgentId) return true;
  if (resolution.kind !== "validation_step") return false;

  const targetRole = normalizeRoleName(resolution.targetRole);
  const demandeOrg = {
    direction_id: demande?.direction_id ?? null,
    departement_id: demande?.departement_id ?? null,
    service_id: demande?.service_id ?? null,
  };
  const candidateScopes = candidateScopesForDemandeOrg(demandeOrg);
  const delegation = await findCoveringDelegation({
    client,
    delegateId: actorAgentId,
    principalId: targetAgentId,
    stepRole: targetRole,
    candidateScopes,
  });
  if (delegation) return true;

  const roles = userEffectiveRoles(user, agent);
  return (
    targetRole === "DIRECTEUR" &&
    roles.includes("DIRECTEUR") &&
    agent?.direction_id != null &&
    demande?.direction_id != null &&
    Number(agent.direction_id) === Number(demande.direction_id)
  );
}

async function buildReturnWorkflowContext({ user, agent, demande, client = prisma }) {
  if (String(demande?.statut || "").toLowerCase() !== "a_modifier") return null;

  const steps = Array.isArray(demande?.validation_steps)
    ? demande.validation_steps
    : await client.validation_steps.findMany({
        where: { demande_id: Number(demande.id) },
        orderBy: { level: "asc" },
      });
  const returnStep = findReturnStep(steps);
  const directionDirector =
    normalizeRoleName(returnStep?.role_name) === "DAF"
      ? await resolveDirectionDirectorAgent(client, demande?.direction_id)
      : null;
  const resolution = resolveReturnTarget({
    steps,
    returnStep,
    demandeurId: demande?.demandeur_id,
    directionDirectorAgentId: directionDirector?.id,
  });
  if (!resolution) return null;

  const targetAgentId = resolution.targetAgentId;
  let targetUserId = null;
  if (targetAgentId != null) {
    const targetAgent = await client.agents.findUnique({
      where: { id: Number(targetAgentId) },
      select: { user_id: true },
    });
    targetUserId = targetAgent?.user_id != null ? Number(targetAgent.user_id) : null;
  }

  const isAdmin = isAdminUser({ tokenRoles: user?.roles, agentRoleName: agent?.roles?.name });
  const canAct = isAdmin
    ? true
    : await canActAsReturnTarget({ user, agent, demande, resolution, client });

  return {
    active: true,
    source_step_id: Number(returnStep.id),
    source_role: normalizeRoleName(returnStep.role_name) || null,
    target_kind: resolution.kind,
    target_step_id: resolution.targetStep?.id != null ? Number(resolution.targetStep.id) : null,
    target_role: resolution.targetRole,
    target_agent_id: targetAgentId,
    target_user_id: targetUserId,
    restart_level: resolution.restartLevel,
    can_edit: canAct,
    can_cancel: canAct,
  };
}

function hasAnyRole(roles = [], list = []) {
  const roleSet = new Set((roles || []).map(normalizeRoleName).filter(Boolean));
  return (list || []).some((r) => roleSet.has(normalizeRoleName(r)));
}

function hasPermission(user, code) {
  const perm = normalizePermissionCode(code);
  if (!perm) return false;
  const list = Array.isArray(user?.permissions) ? user.permissions : [];
  return list.map(normalizePermissionCode).includes(perm);
}

async function canAssignAcheteurForDemande({ user, agent, demande }) {
  if (!user || !agent || !demande) return false;
  if (isAdminUser({ tokenRoles: user?.roles, agentRoleName: agent?.roles?.name })) return true;

  const actorRoles = userEffectiveRoles(user, agent);
  if (actorRoles.includes("DIRECTEUR")) {
    const sameDirection =
      agent?.direction_id != null &&
      demande?.direction_id != null &&
      Number(agent.direction_id) === Number(demande.direction_id);
    if (sameDirection) return true;
  }

  const candidateScopes = candidateScopesForDemandeOrg({
    direction_id: demande?.direction_id ?? null,
    departement_id: demande?.departement_id ?? null,
    service_id: demande?.service_id ?? null,
  });

  const delegation = await findCoveringDelegation({
    delegateId: agent.id,
    stepRole: "DIRECTEUR",
    candidateScopes,
  });
  return Boolean(delegation);
}

function buildDemandeAccessWhere({ user, agent }) {
  const filters = [];
  const roles = userEffectiveRoles(user, agent);
  const canUseGlobalListScope = hasAnyRole(roles, ["ADMIN", "DG", "DGA", "DAF", "COMPTABLE", "CAISSE"]);

  const listScopes = [];
  if (hasPermission(user, "DEMANDE_LIST")) {
    listScopes.push(...getScopesForPermissionFromUser(user, "DEMANDE_LIST"));
  }
  if (hasPermission(user, "DEMANDE_LIST_ALL")) {
    listScopes.push(...getScopesForPermissionFromUser(user, "DEMANDE_LIST_ALL"));
  }

  if (listScopes.length) {
    const scopeWhere = buildOrgScopeWhere(listScopes);
    if (scopeWhere === null) {
      if (canUseGlobalListScope) return null; // global access
      const fallbackWhere = buildOrgScopeWhere(defaultScopesFromAgent(agent));
      if (fallbackWhere === null) return { id: -1 };
      if (fallbackWhere) filters.push(fallbackWhere);
    } else if (scopeWhere) {
      filters.push(scopeWhere);
    }
  }

  if (hasPermission(user, "DEMANDE_LIST_SELF") && agent?.id) {
    filters.push({
      OR: [
        { demandeur_id: Number(agent.id) },
        { created_by_id: Number(agent.id) },
      ],
    });
  }
  if (hasPermission(user, "DEMANDE_LIST_ASSIGNED_ACHETEUR") && agent?.id) {
    filters.push({ acheteur_id: Number(agent.id) });
  }

  if (!filters.length) return { id: -1 };
  if (filters.length === 1) return filters[0];
  return { OR: filters };
}

async function resolveStakeholderUserIds({ demandeId, demande = null, excludeUserId = null }) {
  let demandeRow = demande;
  if (!demandeRow && demandeId) {
    demandeRow = await prisma.demandes_paiement.findUnique({
      where: { id: Number(demandeId) },
      select: {
        id: true,
        uuid: true,
        created_by_id: true,
        agents_demandes_paiement_demandeur_idToagents: { select: { users: { select: { id: true } } } },
        agents_demandes_paiement_created_by_idToagents: { select: { users: { select: { id: true } } } },
      },
    });
  }

  const demandeurUserId = demandeRow?.agents_demandes_paiement_demandeur_idToagents?.users?.id || null;
  const createdByUserId = demandeRow?.agents_demandes_paiement_created_by_idToagents?.users?.id || null;

  const steps = await prisma.validation_steps.findMany({
    where: { demande_id: Number(demandeId) },
    select: { validator_id: true, validated_by_id: true },
  });

  const agentIds = Array.from(
    new Set(
      steps
        .flatMap((s) => [s.validator_id, s.validated_by_id])
        .filter((v) => v != null)
        .map((v) => Number(v))
    )
  );

  let stakeholderUserIds = [];
  if (agentIds.length > 0) {
    const agents = await prisma.agents.findMany({
      where: { id: { in: agentIds } },
      select: { users: { select: { id: true } } },
    });
    stakeholderUserIds = agents.map((a) => a?.users?.id).filter(Boolean);
  }

  const uniq = (arr) => Array.from(new Set(arr.filter(Boolean)));
  const recipients = uniq([demandeurUserId, createdByUserId, ...stakeholderUserIds]).filter(
    (id) => Number(id) !== Number(excludeUserId)
  );

  return { demande: demandeRow, demandeurUserId, createdByUserId, recipients };
}

async function resolveDirectionAcheteurUserIds(directionId, excludeUserId = null) {
  if (directionId == null) return [];
  const rows = await prisma.agents.findMany({
    where: {
      deleted_at: null,
      direction_id: Number(directionId),
      OR: [
        { roles: { is: { name: "ACHETEUR" } } },
        { users: { user_roles: { some: { roles: { name: "ACHETEUR" } } } } },
      ],
    },
    select: { users: { select: { id: true } } },
  });
  return Array.from(
    new Set(
      rows
        .map((row) => row?.users?.id)
        .filter((id) => id != null && Number(id) !== Number(excludeUserId))
        .map(Number)
    )
  );
}
function assertCanReadDemande({ demande, user, agent }) {
  if (!demande) {
    const err = new Error("Demande introuvable");
    err.statusCode = 404;
    throw err;
  }

  const agentUserId = agent?.user_id ?? agent?.users?.id;
  const demandeurUserId = demande?.agents_demandes_paiement_demandeur_idToagents?.user_id;
  const createdByUserId = demande?.agents_demandes_paiement_created_by_idToagents?.user_id;
  const isOwnerByAgentId = Number(demande.demandeur_id) === Number(agent?.id);
  const isOwnerByUserId =
    agentUserId != null && demandeurUserId != null && Number(demandeurUserId) === Number(agentUserId);
  // demandeur_id / created_by_id sont des ids AGENT : ne jamais les comparer à un id utilisateur.
  const isCreatorByAgentId = demande?.created_by_id != null && Number(demande.created_by_id) === Number(agent?.id);
  const isCreatorByUserId =
    agentUserId != null && createdByUserId != null && Number(createdByUserId) === Number(agentUserId);

  if (isOwnerByAgentId || isOwnerByUserId || isCreatorByAgentId || isCreatorByUserId) {
    return true;
  }
  if (
    demande?.return_workflow?.active &&
    demande.return_workflow.can_edit === true &&
    Number(demande.return_workflow.target_agent_id) === Number(agent?.id)
  ) {
    return true;
  }

  const roles = userEffectiveRoles(user, agent);
  const canReadAsValidator =
    (hasPermission(user, "VALIDATION_LIST_PENDING") ||
      hasPermission(user, "VALIDATION_LIST_DONE") ||
      hasPermission(user, "VALIDATION_GET")) &&
    (demande?.validation_steps || []).some(
      (step) =>
        Number(step?.validator_id) === Number(agent?.id) ||
        Number(step?.validated_by_id) === Number(agent?.id)
    );
  if (canReadAsValidator) return true;

  const statut = String(demande?.statut || "").toLowerCase();
  const canReadAsAcheteurPool =
    hasPermission(user, "DEMANDE_LIST_ASSIGNED_ACHETEUR") &&
    hasAnyRole(roles, ["ACHETEUR"]) &&
    agent?.direction_id != null &&
    demande?.direction_id != null &&
    Number(agent.direction_id) === Number(demande.direction_id) &&
    ACHAT_VISIBLE_STATUTS.has(statut);

  if (canReadAsAcheteurPool) return true;

  const accessWhere = buildDemandeAccessWhere({ user, agent });
  if (accessWhere == null) return true;
  if (accessWhere?.id === -1) {
    const err = new Error("Acces refuse");
    err.statusCode = 403;
    throw err;
  }

  // Apply accessWhere to this demande
  const matches = (() => {
    if (accessWhere?.direction_id?.in) {
      return accessWhere.direction_id.in.includes(Number(demande.direction_id));
    }
    if (accessWhere?.departement_id?.in) {
      return accessWhere.departement_id.in.includes(Number(demande.departement_id));
    }
    if (accessWhere?.service_id?.in) {
      return accessWhere.service_id.in.includes(Number(demande.service_id));
    }
    if (accessWhere?.OR && Array.isArray(accessWhere.OR)) {
      return accessWhere.OR.some((cond) => {
        if (cond?.demandeur_id != null) return Number(cond.demandeur_id) === Number(demande.demandeur_id);
        if (cond?.created_by_id != null) return Number(cond.created_by_id) === Number(demande.created_by_id);
        if (cond?.acheteur_id != null) return Number(cond.acheteur_id) === Number(demande.acheteur_id);
        if (cond?.OR && Array.isArray(cond.OR)) {
          return cond.OR.some((inner) => {
            if (inner?.demandeur_id != null) return Number(inner.demandeur_id) === Number(demande.demandeur_id);
            if (inner?.created_by_id != null) return Number(inner.created_by_id) === Number(demande.created_by_id);
            return false;
          });
        }
        if (cond?.direction_id?.in) return cond.direction_id.in.includes(Number(demande.direction_id));
        if (cond?.departement_id?.in) return cond.departement_id.in.includes(Number(demande.departement_id));
        if (cond?.service_id?.in) return cond.service_id.in.includes(Number(demande.service_id));
        return false;
      });
    }
    if (accessWhere?.demandeur_id != null) return Number(accessWhere.demandeur_id) === Number(demande.demandeur_id);
    if (accessWhere?.created_by_id != null) return Number(accessWhere.created_by_id) === Number(demande.created_by_id);
    if (accessWhere?.acheteur_id != null) return Number(accessWhere.acheteur_id) === Number(demande.acheteur_id);
    return false;
  })();

  if (matches) return true;

  const err = new Error("Acces refuse");
  err.statusCode = 403;
  throw err;
}

exports.assertCanReadDemandeByIdOrUuid = async (user, idOrUuid) => {
  const where = isNumericId(idOrUuid) ? { id: Number(idOrUuid) } : { uuid: String(idOrUuid) };

  // Mêmes données que getOne() pour que la règle de lecture soit identique
  // (valideurs via validation_steps, destinataire d'un retour quand statut = a_modifier).
  const demande = await prisma.demandes_paiement.findFirst({
    where: { ...where, deleted_at: null },
    select: {
      id: true,
      uuid: true,
      statut: true,
      demandeur_id: true,
      created_by_id: true,
      acheteur_id: true,
      direction_id: true,
      departement_id: true,
      service_id: true,
      agents_demandes_paiement_demandeur_idToagents: { select: { user_id: true } },
      agents_demandes_paiement_created_by_idToagents: { select: { user_id: true } },
      validation_steps: { orderBy: { level: "asc" } },
    },
  });

  const agent = await getAgentFromUser(user);
  try {
    const returnWorkflow = demande ? await buildReturnWorkflowContext({ user, agent, demande }) : null;
    assertCanReadDemande({
      demande: demande ? { ...demande, return_workflow: returnWorkflow } : demande,
      user,
      agent,
    });
  } catch (err) {
    if (err?.statusCode === 403 && hasPermission(user, "PAIEMENT_GET") && demande?.id) {
      const paiementCount = await prisma.paiements.count({
        where: { demande_id: Number(demande.id) },
      });
      if (paiementCount > 0) return true;
    }
    throw err;
  }
  return true;
};

exports.getDemandeHeader = async (user, idOrUuid) => {
  const where = isNumericId(idOrUuid) ? { id: Number(idOrUuid) } : { uuid: String(idOrUuid) };

  const demande = await prisma.demandes_paiement.findFirst({
    where: { ...where, deleted_at: null },
    select: {
      id: true,
      uuid: true,
      demandeur_id: true,
      created_by_id: true,
      acheteur_id: true,
      direction_id: true,
      departement_id: true,
      service_id: true,
      agents_demandes_paiement_demandeur_idToagents: { select: { user_id: true } },
      agents_demandes_paiement_created_by_idToagents: { select: { user_id: true } },
    },
  });

  const agent = await getAgentFromUser(user);
  assertCanReadDemande({ demande, user, agent });

  return demande;
};

exports.startCreateSignature = async (user, payload = {}) => {
  const userId = getUserIdFromToken(user);
  if (!userId) throw withStatusCode(new Error("Unauthorized"), 401);

  const { agent, actorAgent, montantAPayer, remiseCalc } = await prepareCreateDemandePayload(user, payload);
  const demandeUuid = uuidv4();

  const pdfBuffer = await buildDemandeCreationSignaturePdf({
    demandeUuid,
    payload,
    signerAgent: actorAgent,
    demandeurAgent: agent,
    montantAPayer,
    remiseCalc,
  });

  const { first_name, last_name } = splitAgentName(actorAgent);
  const email = actorAgent?.users?.email ? String(actorAgent.users.email).trim() : "";
  if (!email) throw new Error("Email du signataire introuvable");

  const recipientId = "temp_signer_1";
  const signingRequest = await firma.createSigningRequest({
    name: `Creation demande ${demandeUuid}`,
    document: pdfBuffer.toString("base64"),
    recipients: [
      {
        id: recipientId,
        first_name,
        last_name,
        email,
        designation: "Signer",
        order: 1,
      },
    ],
    fields: buildSignatureFields({ recipientId }),
    allow_download: true,
    attach_pdf_on_finish: true,
    settings: {
      send_signing_email: false,
      send_finish_email: false,
      allow_download: true,
      attach_pdf_on_finish: true,
    },
  });

  const signingRequestId = firma.extractSigningRequestId(signingRequest);
  if (!signingRequestId) throw new Error("Firma: ID de signature introuvable");

  try {
    await firma.sendSigningRequest(signingRequestId);
  } catch (e) {
    if (e?.statusCode && Number(e.statusCode) !== 404) throw e;
  }

  const resolved = await firma.resolveSignerUser(signingRequestId, email, {
    attempts: 5,
    delayMs: 350,
  });
  const signerUserId = resolved.signerUserId;
  const signingUrl =
    resolved.signingUrl || (signerUserId ? `https://app.firma.dev/signing/${String(signerUserId)}` : "");
  if (!signerUserId && !signingUrl) throw new Error("Firma: signataire introuvable");

  const signaturePayload = {
    signer_user_id: Number(userId),
    signer_agent_id: Number(actorAgent.id),
    demandeur_agent_id: Number(agent.id),
    signer_email: email,
    created_at: new Date().toISOString(),
    demande_uuid: demandeUuid,
  };

  const sessionPayload = { ...(payload || {}), demande_uuid: demandeUuid };

  const session = await signatureSessions.createSignatureSession({
    entity_type: "demande",
    action: "create",
    entity_id: null,
    signer_user_id: Number(userId),
    signer_agent_id: Number(actorAgent.id),
    signature_provider: "firma",
    signature_request_id: String(signingRequestId),
    signature_request_user_id: signerUserId != null ? String(signerUserId) : null,
    signature_status: "pending",
    payload: sessionPayload,
    signature_payload: signaturePayload,
  });

  return {
    sessionId: session.id,
    signingRequestId: String(signingRequestId),
    signingRequestUserId: signerUserId != null ? String(signerUserId) : null,
    signingUrl,
  };
};

exports.completeCreateSignature = async (user, sessionId) => {
  const userId = getUserIdFromToken(user);
  if (!userId) throw withStatusCode(new Error("Unauthorized"), 401);
  if (!sessionId) throw withStatusCode(new Error("Session de signature manquante"), 400);

  const session = await signatureSessions.getSignatureSessionById(sessionId);
  if (!session) throw withStatusCode(new Error("Session de signature introuvable"), 404);
  if (session.entity_type !== "demande" || session.action !== "create") {
    throw withStatusCode(new Error("Session de signature invalide"), 400);
  }
  if (session.signer_user_id && Number(session.signer_user_id) !== Number(userId)) {
    throw withStatusCode(new Error("Non autorise"), 403);
  }
  if (session.signature_status === "completed") {
    if (session.entity_id) {
      const existing = await prisma.demandes_paiement.findUnique({ where: { id: Number(session.entity_id) } });
      return existing || { alreadyCompleted: true };
    }
    return { alreadyCompleted: true };
  }
  if (!session.signature_request_id) {
    throw new Error("Signature non initialisee");
  }

  const agent = await getAgentFromUser(user);
  const fallbackEmail = agent?.users?.email ? String(agent.users.email).trim() : "";
  const waitResult = await firma.waitForSignerFinished(session.signature_request_id, {
    signerUserId: session.signature_request_user_id,
    email: fallbackEmail,
  });
  const signerUser = waitResult.signerUser;
  if (!signerUser) throw new Error("Signature introuvable");
  if (!firma.isSignerFinished(signerUser) && !waitResult.requestFinished) {
    throw withStatusCode(new Error("Signature non terminee"), 409);
  }

  const signerUserId = firma.extractUserId(signerUser);
  if (!session.signature_request_user_id && signerUserId) {
    await signatureSessions.updateSignatureSession(session.id, {
      signature_request_user_id: String(signerUserId),
    });
  }

  let finalDocumentUrl = null;
  try {
    const request = await firma.getSigningRequest(session.signature_request_id);
    finalDocumentUrl = firma.extractFinalDocumentUrl(request) || null;
  } catch {
    // ignore download url errors
  }

  const payload = session.payload || {};
  const demande = await exports.createDemande(user, payload, { signatureValidated: true });

  await signatureSessions.updateSignatureSession(session.id, {
    signature_status: "completed",
    signature_url: finalDocumentUrl || null,
    entity_id: Number(demande.id),
    signature_payload: {
      ...(session.signature_payload || {}),
      completed_at: new Date().toISOString(),
      final_document_url: finalDocumentUrl || null,
    },
  });

  return { ...demande, signature_url: finalDocumentUrl || null };
};

function normalizeBooleanLikeString(value) {
  if (typeof value !== "string") return null;
  const v = value.trim().toLowerCase();
  if (!v) return null;
  if (["true", "1", "oui", "yes"].includes(v)) return true;
  if (["false", "0", "non", "no"].includes(v)) return false;
  return null;
}

function normalizeDafCritere4(value) {
  if (value == null) return null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const boolLike = normalizeBooleanLikeString(trimmed);
    if (boolLike === true) return "Oui";
    if (boolLike === false) return "Non";
    return trimmed;
  }
  if (typeof value === "boolean") return value ? "Oui" : "Non";
  if (typeof value === "number") return value ? "Oui" : "Non";
  const fallback = String(value).trim();
  return fallback || null;
}

function normalizePaiementMode(value) {
  if (!value) return null;
  const v = String(value).replace(/\s/g, "");
  if (["70/30", "50/50", "100/100"].includes(v)) return v;
  return null;
}

function computeItemsTotal(items = []) {
  let total = 0;
  let hasPricedItems = false;

  for (const it of items) {
    const q = Number(it?.quantite);
    const pu = Number(it?.prix_unitaire);
    const tl = Number(it?.total_ligne);

    if (Number.isFinite(q) && Number.isFinite(pu)) {
      const line = q * pu;
      if (Number.isFinite(line)) total += line;
      hasPricedItems = true;
      continue;
    }

    if (Number.isFinite(tl)) {
      total += tl;
      hasPricedItems = true;
    }
  }

  return { total, hasPricedItems };
}

function computeMontantNet({ montantBrut, remise_type, remise_valeur }) {
  const brutNum = Number(montantBrut);
  const brut = Number.isFinite(brutNum) ? brutNum : 0;
  const type = remise_type ? String(remise_type) : null;
  const valNum = Number(remise_valeur);
  const val = Number.isFinite(valNum) ? valNum : 0;

  let remise = 0;
  if (type === "montant") remise = val;
  if (type === "pourcentage") remise = brut * (val / 100);

  const net = Math.max(0, brut - (Number.isFinite(remise) ? remise : 0));

  return {
    montant_net: net,
    remise_type: type || null,
    remise_valeur: type ? val : null,
  };
}

function buildPaiementConditions({ total, mode }) {
  const totalNum = Number(total) || 0;
  const normalized = normalizePaiementMode(mode) || "100/100";

  let parts = [100];
  if (normalized === "70/30") parts = [70, 30];
  if (normalized === "50/50") parts = [50, 50];

  return parts.map((p, idx) => {
    const montant_prevu = (totalNum * p) / 100;
    return {
      label: `Tranche ${idx + 1}`,
      pourcentage: p,
      montant_prevu,
      condition_texte: null,
    };
  });
}

function buildCustomPaiementConditions({ total, tranches = [] }) {
  const totalNum = Number(total) || 0;
  const out = [];

  for (const [idx, t] of tranches.entries()) {
    const label = t?.label ? String(t.label) : `Tranche ${idx + 1}`;
    const p = t?.pourcentage != null ? Number(t.pourcentage) : null;
    const m = t?.montant_prevu != null ? Number(t.montant_prevu) : null;

    if (Number.isFinite(p)) {
      out.push({
        label,
        pourcentage: p,
        montant_prevu: (totalNum * p) / 100,
        condition_texte: t?.condition_texte ? String(t.condition_texte) : null,
      });
      continue;
    }

    if (Number.isFinite(m)) {
      out.push({
        label,
        pourcentage: totalNum ? (m / totalNum) * 100 : null,
        montant_prevu: m,
        condition_texte: t?.condition_texte ? String(t.condition_texte) : null,
      });
      continue;
    }
  }

  return out;
}

function computeTranchesPourcentageSum(total, tranches = []) {
  const totalNum = Number(total);
  let sum = 0;
  let hasAny = false;

  for (const t of tranches) {
    const p = t?.pourcentage != null ? Number(t.pourcentage) : null;
    if (Number.isFinite(p)) {
      sum += p;
      hasAny = true;
      continue;
    }
    const m = t?.montant_prevu != null ? Number(t.montant_prevu) : null;
    if (Number.isFinite(m) && Number.isFinite(totalNum) && totalNum > 0) {
      sum += (m / totalNum) * 100;
      hasAny = true;
    }
  }

  return { sum, hasAny };
}

function assertTranchesSumTo100(total, tranches, label = "Conditions de paiement") {
  const { sum, hasAny } = computeTranchesPourcentageSum(total, tranches);
  if (!hasAny) {
    throw withStatusCode(new Error(`${label}: au moins une tranche est requise`), 400);
  }
  if (Math.abs(sum - 100) > 0.01) {
    throw withStatusCode(new Error(`${label}: la somme des pourcentages doit etre 100%`), 400);
  }
}

function formatMoneyValue(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return "-";
  const formatted = new Intl.NumberFormat("fr-FR").format(n);
  return formatted.replace(/[\u202F\u00A0]/g, " ");
}

function formatDateTime(value) {
  if (!value) return "-";
  const dt = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(dt.getTime())) return "-";
  return new Intl.DateTimeFormat("fr-FR", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(dt);
}

function agentDisplayName(agent) {
  const prenom = agent?.prenom ? String(agent.prenom).trim() : "";
  const nom = agent?.nom ? String(agent.nom).trim() : "";
  const full = `${prenom} ${nom}`.trim();
  if (full) return full;
  const email = agent?.users?.email ? String(agent.users.email).trim() : "";
  return email || "-";
}

function splitAgentName(agent) {
  const prenom = agent?.prenom ? String(agent.prenom).trim() : "";
  const nom = agent?.nom ? String(agent.nom).trim() : "";
  if (prenom || nom) return { first_name: prenom || nom || "Signataire", last_name: nom || "" };

  const email = agent?.users?.email ? String(agent.users.email).trim() : "";
  if (!email) return { first_name: "Signataire", last_name: "" };
  const [user] = email.split("@");
  return { first_name: user || "Signataire", last_name: "" };
}

function buildSignatureFields({ recipientId }) {
  return signaturePdfTemplate.buildSignatureFields({ recipientId });
}

function buildDemandeCreationSignaturePdf({ demandeUuid, payload, signerAgent, demandeurAgent, montantAPayer, remiseCalc }) {
  const devise = payload?.devise ? String(payload.devise) : "FCFA";
  const montantNet = remiseCalc?.montant_net != null ? remiseCalc.montant_net : montantAPayer;
  const itemsCount = Array.isArray(payload?.items) ? payload.items.filter((it) => it?.designation).length : 0;
  const signerName = agentDisplayName(signerAgent);
  const demandeurName = agentDisplayName(demandeurAgent || signerAgent);

  return signaturePdfTemplate.buildSignaturePdf({
    title: "Creation de demande",
    subtitle: "Validation electronique de la creation d'une demande de depense",
    reference: demandeUuid || "-",
    generatedAtText: formatDateTime(new Date()),
    signerName,
    note: "Le signataire confirme la creation de cette demande et l'exactitude des informations renseignees.",
    footer: "Ce document sert uniquement de preuve de signature electronique pour la creation.",
    rows: [
      { label: "Motif", value: payload?.motif || "-" },
      { label: "Beneficiaire", value: payload?.beneficiaire || "-" },
      { label: "Montant brut", value: montantAPayer != null ? `${formatMoneyValue(montantAPayer)} ${devise}` : "-" },
      { label: "Montant net", value: montantNet != null ? `${formatMoneyValue(montantNet)} ${devise}` : "-" },
      { label: "Demandeur", value: demandeurName },
      { label: "Saisi par", value: signerName },
      { label: "Nombre d'articles", value: itemsCount ? String(itemsCount) : "-" },
    ],
  });
}

async function prepareCreateDemandePayload(user, payload) {
  const { actorAgent, demandeurAgent, flow, isForAnotherAgent } = await resolveCreateDemandeContext(user, payload);
  if (!payload.motif) throw new Error("motif requis");
  if (!payload.beneficiaire) throw new Error("beneficiaire requis");

  const items = Array.isArray(payload.items) ? payload.items : [];

  let montantAPayer = payload.montant;
  if (items.length > 0) {
    const { total: totalItems, hasPricedItems } = computeItemsTotal(items);
    if (hasPricedItems) montantAPayer = totalItems;
  }

  if (montantAPayer == null) throw new Error("montant requis");

  const remiseCalc = computeMontantNet({
    montantBrut: montantAPayer,
    remise_type: payload.remise_type,
    remise_valeur: payload.remise_valeur,
  });

  if (payload.conditions_paiement_custom !== undefined && payload.conditions_paiement_mode !== undefined) {
    throw withStatusCode(new Error("Fournir soit conditions_paiement_mode, soit conditions_paiement_custom"), 400);
  }

  const hasCustomRaw = payload.conditions_paiement_custom !== undefined;
  if (hasCustomRaw && !Array.isArray(payload.conditions_paiement_custom)) {
    throw withStatusCode(new Error("conditions_paiement_custom invalide"), 400);
  }
  const customTranches = Array.isArray(payload.conditions_paiement_custom) ? payload.conditions_paiement_custom : null;
  if (customTranches) {
    const totalForValidation = remiseCalc.montant_net != null ? remiseCalc.montant_net : montantAPayer;
    assertTranchesSumTo100(totalForValidation, customTranches);
  }

  for (const it of items) {
    const designation = String(it?.designation ?? "").trim();
    const unite = String(it?.unite ?? "").trim();
    const specifications = String(it?.specifications ?? "").trim();
    const qRaw = it?.quantite;
    const puRaw = it?.prix_unitaire;
    const tlRaw = it?.total_ligne;

    const hasAnyField =
      designation ||
      unite ||
      specifications ||
      (qRaw !== undefined && qRaw !== null && String(qRaw).trim() !== "") ||
      (puRaw !== undefined && puRaw !== null && String(puRaw).trim() !== "") ||
      (tlRaw !== undefined && tlRaw !== null && String(tlRaw).trim() !== "");

    if (!hasAnyField) continue;
    if (!designation) throw withStatusCode(new Error("Chaque item doit avoir une designation"), 400);

    const q = qRaw === undefined || qRaw === null || String(qRaw).trim() === "" ? 1 : Number(qRaw);
    if (!Number.isFinite(q) || q <= 0) throw withStatusCode(new Error("Quantite invalide sur un item"), 400);

    if (puRaw !== undefined && puRaw !== null && String(puRaw).trim() !== "") {
      const pu = Number(puRaw);
      if (!Number.isFinite(pu) || pu < 0) throw withStatusCode(new Error("Prix unitaire invalide sur un item"), 400);
    }

    if (tlRaw !== undefined && tlRaw !== null && String(tlRaw).trim() !== "") {
      const tl = Number(tlRaw);
      if (!Number.isFinite(tl) || tl < 0) throw withStatusCode(new Error("Total ligne invalide sur un item"), 400);
    }
  }

  return {
    agent: demandeurAgent,
    actorAgent,
    flow,
    items,
    montantAPayer,
    remiseCalc,
    customTranches,
    isForAnotherAgent,
  };
}

function toStageStatus(roleName) {
  return `validation_${String(roleName).toLowerCase()}`;
}

function resolveHierarchyLevel(agent) {
  if (agent?.service_id) return "SERVICE";
  if (agent?.departement_id) return "DEPARTEMENT";
  if (agent?.direction_id) return "DIRECTION";
  return "UNKNOWN";
}

function flowCodeForHierarchy(level) {
  if (level === "SERVICE") return "FLOW_DEMANDEUR_LAMBDA";
  if (level === "DEPARTEMENT") return "FLOW_RESPONSABLE";
  if (level === "DIRECTION") return "FLOW_DIRECTEUR";
  return "FLOW_DEMANDEUR_LAMBDA";
}

function flowCodeForAgent(agent) {
  const role = normalizeRoleName(agent?.roles?.name);
  if (role === "ASSISTANTE_TECHNIQUE") return "FLOW_ASSISTANTE_TECHNIQUE";
  const level = resolveHierarchyLevel(agent);
  return flowCodeForHierarchy(level);
}

async function resolveValidationFlowForAgent(agent) {
  const code = flowCodeForAgent(agent);

  let flow = await prisma.validation_flows.findFirst({
    where: { code, is_active: true },
    include: { validation_flow_steps: { orderBy: { step_order: "asc" } } },
  });
  if (flow) return flow;

  // fallback: any active flow
  flow = await prisma.validation_flows.findFirst({
    where: { is_active: true },
    include: { validation_flow_steps: { orderBy: { step_order: "asc" } } },
  });
  if (!flow) throw new Error("Validation flow introuvable");
  return flow;
}

async function resolveHierarchyChain(tx, demandeOrg) {
  const demandeurId = demandeOrg?.demandeur_id ? Number(demandeOrg.demandeur_id) : null;
  if (!demandeurId) return { demandeur: null, responsable: null, directeur: null };

  const demandeur = await tx.agents.findFirst({
    where: { id: demandeurId, deleted_at: null },
    select: { id: true, service_id: true, departement_id: true, direction_id: true, manager_id: true, roles: { select: { name: true } } },
  });
  if (!demandeur) return { demandeur: null, responsable: null, directeur: null };

  let responsable = null;
  let directeur = null;

  if (demandeur.service_id) {
    if (!demandeur.manager_id) {
      throw new Error("Responsable manquant: le demandeur n'a pas de manager.");
    }
    const manager = await tx.agents.findFirst({
      where: { id: Number(demandeur.manager_id), deleted_at: null },
      select: { id: true, service_id: true, departement_id: true, direction_id: true, manager_id: true },
    });
    if (!manager) throw new Error("Responsable manquant: manager introuvable.");

    if (manager.departement_id) {
      responsable = manager;
      if (manager.manager_id) {
        directeur = await tx.agents.findFirst({
          where: { id: Number(manager.manager_id), deleted_at: null },
          select: { id: true, service_id: true, departement_id: true, direction_id: true, manager_id: true },
        });
      }
    } else if (manager.direction_id) {
      // Pas de responsable: le manager est directement directeur
      directeur = manager;
    } else if (manager.service_id) {
      throw new Error("Responsable invalide: manager au niveau service.");
    }
  } else if (demandeur.departement_id) {
    responsable = demandeur;
    if (demandeur.manager_id) {
      directeur = await tx.agents.findFirst({
        where: { id: Number(demandeur.manager_id), deleted_at: null },
        select: { id: true, service_id: true, departement_id: true, direction_id: true, manager_id: true },
      });
    }
  } else if (demandeur.direction_id) {
    const demandeurRole = normalizeRoleName(demandeur?.roles?.name);
    if (demandeurRole === "DIRECTEUR") {
      directeur = demandeur;
    }
  }

  return { demandeur, responsable, directeur };
}

async function resolveValidatorForRole(tx, roleName, demandeOrg) {
  const role = String(roleName || "").trim().toUpperCase();
  const baseWhere = {
    deleted_at: null,
    OR: [
      // rôle principal (agents.role_id -> roles.name)
      { roles: { is: { name: role } } },
      // rôle secondaire (users.user_roles)
      { users: { user_roles: { some: { roles: { name: role } } } } },
    ],
  };

  if (["DIRECTEUR", "ASSISTANTE_TECHNIQUE"].includes(role)) {
    if (!demandeOrg?.direction_id) return null;
    return tx.agents.findFirst({
      where: { ...baseWhere, direction_id: Number(demandeOrg.direction_id) },
      orderBy: { id: "asc" },
    });
  }

  return tx.agents.findFirst({
    where: baseWhere,
    orderBy: { id: "asc" },
  });
}

async function buildValidationStepsForDemande(tx, flow, demande) {
  const steps = await tx.validation_flow_steps.findMany({
    where: { flow_id: Number(flow.id) },
    orderBy: { step_order: "asc" },
  });
  const stopRole = normalizeValidationStopRole(demande?.validation_stop_role);
  const filteredSteps =
    stopRole && steps.length
      ? (() => {
          const idx = steps.findIndex((s) => normalizeRoleName(s.role_name) === stopRole);
          return idx >= 0 ? steps.slice(0, idx + 1) : steps;
        })()
      : steps;

  const hierarchy = await resolveHierarchyChain(tx, demande);

  const created = [];
  let isFirst = true;
  for (const s of filteredSteps) {
    const role = String(s.role_name || "").trim().toUpperCase();
    let validator = null;

    if (role === "RESPONSABLE") {
      validator = hierarchy.responsable || null;
      if (!validator) {
        continue; // pas de responsable, on saute l'etape
      }
    } else if (role === "DIRECTEUR") {
      validator = hierarchy.directeur || (await resolveValidatorForRole(tx, role, demande));
    } else {
      validator = await resolveValidatorForRole(tx, role, demande);
    }

    const validator_id = validator?.id || null;

    if (!validator_id) {
      if (s.required === false) continue;
      throw new Error(`Aucun validateur trouve pour le role ${role}`);
    }

    // Ne pas dédupliquer: un même agent peut valider plusieurs rôles (ex: DIRECTEUR + DAF)
    const row = await tx.validation_steps.create({
      data: {
        uuid: uuidv4(),
        demande_id: demande.id,
        level: s.step_order,
        role_name: s.role_name,
        validator_id,
        status: isFirst ? "en_attente" : "bloque",
        validated_by_id: null,
        commentaire: null,
        signature_url: null,
        validated_at: null,
      },
    });

    created.push(row);
    if (isFirst) isFirst = false;
  }

  if (!created.length) {
    throw new Error("Aucun validateur disponible pour cette demande");
  }

  return created;
}

exports.createDemande = async (user, payload, options = {}) => {
  const { agent, actorAgent, flow, items, montantAPayer, remiseCalc, customTranches } = await prepareCreateDemandePayload(
    user,
    payload
  );
  const rawUuid = payload?.demande_uuid ? String(payload.demande_uuid).trim() : "";
  const demandeUuid = rawUuid || uuidv4();

  const demande = await prisma.$transaction(async (tx) => {
    const demande = await tx.demandes_paiement.create({
      data: {
        uuid: demandeUuid,
        motif: payload.motif,
        description: payload.description || null,
        montant: String(montantAPayer),
        remise_type: remiseCalc.remise_type,
        remise_valeur: remiseCalc.remise_valeur != null ? String(remiseCalc.remise_valeur) : null,
        montant_net: String(remiseCalc.montant_net),
        devise: payload.devise || null,
        taux_change: payload.taux_change || null,
        montant_base: payload.montant_base || null,
        beneficiaire: payload.beneficiaire,
        remarque: payload.remarque || null,
        demandeur_id: agent.id,
        created_by_id: actorAgent?.id ? Number(actorAgent.id) : null,
        direction_id: agent.direction_id || null,
        departement_id: agent.departement_id || null,
        service_id: agent.service_id || null,
        statut: "soumise",
        budget_prevu: payload.budget_prevu ?? null,
        budget_disponible: payload.budget_disponible ?? null,
        paiement_immediat: payload.paiement_immediat ?? null,
        validation_oci: payload.validation_oci ?? null,
        daf_critere4: normalizeDafCritere4(payload.daf_critere4),
        ajournee: false,
        ajournee_le: null,
        ajournee_par_id: null,
        validation_flow_id: flow.id,
      },
    });

    if (items.length > 0) {
      for (const it of items) {
        const designation = String(it?.designation ?? "").trim();
        if (!designation) continue;
        const quantite = it?.quantite != null && String(it.quantite).trim() !== "" ? Number(it.quantite) : 1;
        const prix_unitaire = it?.prix_unitaire != null && String(it.prix_unitaire).trim() !== "" ? Number(it.prix_unitaire) : null;
        const total_ligne =
          Number.isFinite(quantite) && Number.isFinite(prix_unitaire) ? Number(quantite) * Number(prix_unitaire) : null;

        await tx.demande_items.create({
          data: {
            uuid: uuidv4(),
            demande_id: demande.id,
            designation,
            quantite: quantite || 1,
            prix_unitaire: prix_unitaire != null ? String(prix_unitaire) : null,
            unite: it?.unite ? String(it.unite).trim() : null,
            specifications: it?.specifications ? String(it.specifications).trim() : null,
            total_ligne: total_ligne != null ? String(total_ligne) : null,
          },
        });
      }
    }

    const paiementMode = normalizePaiementMode(payload.conditions_paiement_mode);
    const totalForConditions = demande.montant_net != null ? demande.montant_net : demande.montant;
    const conditions = customTranches
      ? buildCustomPaiementConditions({ total: totalForConditions, tranches: customTranches })
      : buildPaiementConditions({ total: totalForConditions, mode: paiementMode || "100/100" });

    if (conditions.length > 0) {
      await tx.conditions_paiement.createMany({
        data: conditions.map((c, idx) => ({
          uuid: uuidv4(),
          demande_id: demande.id,
          source: "DEMANDEUR",
          label: c.label || `Tranche ${idx + 1}`,
          pourcentage: c.pourcentage,
          montant_prevu: c.montant_prevu,
          date_echeance: null,
          condition_texte: c.condition_texte,
          statut: "prevu",
          paiement_id: null,
          created_at: new Date(),
          updated_at: new Date(),
        })),
      });
    }

    await buildValidationStepsForDemande(tx, flow, demande);

    return demande;
  });

  try {
    const first = await prisma.validation_steps.findFirst({
      where: { demande_id: demande.id },
      orderBy: { level: "asc" },
    });

    if (first?.validator_id) {
      const firstValidator = await prisma.agents.findUnique({
        where: { id: Number(first.validator_id) },
        include: { users: true },
      });

      if (firstValidator?.users?.id) {
        await notifications.createNotification({
          user_id: firstValidator.users.id,
          type: "validation_pending",
          demande_id: demande.id,
          message: `Une demande est en attente de votre validation (${first.role_name}).`,
          meta: { demandeUuid: demande.uuid, level: 1, role: first.role_name },
          sendEmailNow: true,
        });
      }
    }
  } catch {
    // ignore notification errors
  }

  return demande;
};

exports.listDemandes = async (user, query) => {
  const whereBase = { deleted_at: null };

  const agent = await getAgentFromUser(user);
  const roles = userEffectiveRoles(user, agent);
  const canViewDirectionByEntity = hasPermission(user, "VIEW_GLOBAL_DASH_BY_ENTITY");
  const achatPoolView = isTruthyFlag(query?.achat_pool ?? query?.achatPool ?? query?.achat_view ?? query?.achatView);
  const canUseAchatPool = achatPoolView && hasPermission(user, "DEMANDE_LIST_ASSIGNED_ACHETEUR");

  let where = null;
  if (canUseAchatPool) {
    if (!agent?.direction_id) return [];
    where = { AND: [whereBase, { direction_id: Number(agent.direction_id) }] };
  } else {
    const accessWhere = buildDemandeAccessWhere({ user, agent });
    where = accessWhere ? { AND: [whereBase, accessWhere] } : whereBase;
  }

  const rawStatuts = query.statut ? (Array.isArray(query.statut) ? query.statut : String(query.statut).split(",")) : [];
  let requestedStatuts = rawStatuts.map((s) => String(s || "").trim()).filter(Boolean);
  if (canUseAchatPool) {
    const allowed = new Set(Array.from(ACHAT_VISIBLE_STATUTS));
    if (requestedStatuts.length === 0) {
      requestedStatuts = Array.from(allowed);
    } else {
      requestedStatuts = requestedStatuts.filter((s) => allowed.has(String(s).toLowerCase()));
    }
    if (!requestedStatuts.length) return [];
  }
  if (requestedStatuts.length === 1) where.statut = requestedStatuts[0];
  else if (requestedStatuts.length > 1) where.statut = { in: requestedStatuts };

  if (canUseAchatPool) {
    const achatDecision = String(query?.achat_decision ?? query?.achatDecision ?? "")
      .trim()
      .toLowerCase();
    if (achatDecision === "pending") {
      where = { AND: [where, { achat_requis: null }] };
    } else if (achatDecision === "done") {
      where = {
        AND: [
          where,
          {
            OR: [
              { achat_requis: { not: null } },
              { statut: { in: ["achat_effectue", "receptionnee", "cloture", "cloturee"] } },
            ],
          },
        ],
      };
    }
  }

  if (query.demandeur_id) where.demandeur_id = Number(query.demandeur_id);
  if (query.beneficiaire) {
    // MySQL collations are case-insensitive in this project; Prisma's `mode`
    // option is PostgreSQL-only and fails on MySQL.
    where.beneficiaire = { contains: String(query.beneficiaire) };
  }

  if (query.roleView) {
    const roleViewNormalized = String(query.roleView).toUpperCase();
    switch (roleViewNormalized) {
      case "DEMANDEUR":
        if (agent) where.demandeur_id = Number(agent.id);
        break;
      case "RESPONSABLE":
        if (agent?.direction_id) where.direction_id = Number(agent.direction_id);
        break;
      case "DIRECTION":
        if (query.direction_id) where.direction_id = Number(query.direction_id);
        break;
      case "GLOBAL":
        if (hasAnyRole(roles, ["ADMIN", "DG", "DGA", "DAF", "COMPTABLE", "CAISSE"])) {
          // full global view
          break;
        }
        if (hasPermission(user, "DEMANDE_LIST_ASSIGNED_ACHETEUR") && agent?.id) {
          where.acheteur_id = Number(agent.id);
          break;
        }
        if (hasAnyRole(roles, ["DIRECTEUR"]) && agent?.direction_id) {
          where.direction_id = Number(agent.direction_id);
          break;
        }
        if (hasAnyRole(roles, ["RESPONSABLE"])) {
          if (canViewDirectionByEntity && agent?.direction_id) {
            where.direction_id = Number(agent.direction_id);
          } else if (agent?.departement_id) {
            where.departement_id = Number(agent.departement_id);
          } else if (agent?.service_id) {
            where.service_id = Number(agent.service_id);
          } else if (agent?.id) {
            where.demandeur_id = Number(agent.id);
          }
          break;
        }
        if (agent?.id) where.demandeur_id = Number(agent.id);
        break;
      default:
        break;
    }
  }

  const assignedAcheteurOnly =
    String(query?.assigned_acheteur ?? query?.assignedAcheteur ?? "")
      .trim()
      .toLowerCase() === "1" ||
    String(query?.assigned_acheteur ?? query?.assignedAcheteur ?? "")
      .trim()
      .toLowerCase() === "true";
  if (assignedAcheteurOnly && !canUseAchatPool) {
    if (!agent?.id) return [];
    where.acheteur_id = Number(agent.id);
  }

  return prisma.demandes_paiement.findMany({
    where,
    orderBy: [{ updated_at: "desc" }, { id: "desc" }], // dernière activité en premier
    include: {
      agents_demandes_paiement_acheteur_idToagents: {
        include: { users: true, directions: true, departements: true, services: true, roles: true },
      },
      agents_demandes_paiement_achat_decision_par_idToagents: {
        include: { users: true, roles: true },
      },
      agents_demandes_paiement_created_by_idToagents: {
        include: { users: true, directions: true, departements: true, services: true, roles: true },
      },
      lignes_budgetaires: true,
      agents_demandes_paiement_ligne_budgetaire_assignee_par_idToagents: { include: { users: true, roles: true } },
      conditions_paiement: { orderBy: { id: "asc" } },
      validation_steps: { orderBy: { level: "asc" } },
      documents: true,
    },
  });
};

exports.listMyDemandes = async (user) => {
  const agent = await getAgentFromUser(user);
  return prisma.demandes_paiement.findMany({
    where: {
      deleted_at: null,
      OR: [
        { demandeur_id: agent.id },
        { created_by_id: agent.id },
      ],
    },
    orderBy: [{ updated_at: "desc" }, { id: "desc" }], // dernière activité en premier
    include: {
      agents_demandes_paiement_acheteur_idToagents: { include: { users: true, roles: true } },
      agents_demandes_paiement_achat_decision_par_idToagents: { include: { users: true, roles: true } },
      agents_demandes_paiement_created_by_idToagents: { include: { users: true, roles: true } },
      lignes_budgetaires: true,
      agents_demandes_paiement_ligne_budgetaire_assignee_par_idToagents: { include: { users: true, roles: true } },
      conditions_paiement: { orderBy: { id: "asc" } },
      validation_steps: { orderBy: { level: "asc" } },
      demande_items: true,
      documents: true,
    },
  });
};

exports.listByDemandeur = async (user, demandeurId) => {
  // Même périmètre de visibilité que la liste globale (pas d'accès à des demandes hors périmètre).
  const agent = await getAgentFromUser(user);
  const accessWhere = buildDemandeAccessWhere({ user, agent });
  const baseWhere = { deleted_at: null, demandeur_id: Number(demandeurId) };
  return prisma.demandes_paiement.findMany({
    where: accessWhere ? { AND: [baseWhere, accessWhere] } : baseWhere,
    orderBy: [{ updated_at: "desc" }, { id: "desc" }], // dernière activité en premier
    include: {
      agents_demandes_paiement_acheteur_idToagents: { include: { users: true, roles: true } },
      agents_demandes_paiement_achat_decision_par_idToagents: { include: { users: true, roles: true } },
      lignes_budgetaires: true,
      agents_demandes_paiement_ligne_budgetaire_assignee_par_idToagents: { include: { users: true, roles: true } },
      conditions_paiement: { orderBy: { id: "asc" } },
      validation_steps: { orderBy: { level: "asc" } },
      demande_items: true,
      documents: true,
    },
  });
};

exports.listCreateForAgentCandidates = async (user, query = {}) => {
  const actorAgent = await getAgentFromUser(user);
  const q = String(query?.q || query?.search || "").trim();
  const limitRaw = Number(query?.limit || 200);
  const take = Number.isFinite(limitRaw) ? Math.min(Math.max(Math.trunc(limitRaw), 1), 500) : 200;
  const now = new Date();

  const delegations = await prisma.delegations.findMany({
    where: {
      delegate_id: Number(actorAgent.id),
      is_active: true,
      start_at: { lte: now },
      end_at: { gte: now },
    },
    orderBy: [{ start_at: "asc" }, { id: "asc" }],
    include: {
      agents_delegations_principal_idToagents: {
        include: {
          users: true,
          roles: true,
          directions: true,
          departements: true,
          services: true,
        },
      },
    },
  });

  const byPrincipal = new Map();
  for (const delegation of delegations) {
    const agent = delegation.agents_delegations_principal_idToagents;
    if (!agent || agent.deleted_at || !agent.users?.is_active || agent.users?.deleted_at) continue;
    if (!delegationScopeCoversAgent(delegation.scope, agent)) continue;
    const labelHaystack = [
      agent.nom,
      agent.prenom,
      agent.users?.email,
      agent.roles?.name,
      agent.directions?.nom,
      agent.departements?.nom,
      agent.services?.nom,
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    if (q && !labelHaystack.includes(q.toLowerCase())) continue;

    const existing = byPrincipal.get(Number(agent.id));
    const delegationInfo = {
      id: delegation.id,
      uuid: delegation.uuid,
      role_name: delegation.role_name,
      scope: delegation.scope || "GLOBAL",
      start_at: delegation.start_at,
      end_at: delegation.end_at,
    };

    if (existing) {
      existing.delegations.push(delegationInfo);
      continue;
    }

    byPrincipal.set(Number(agent.id), {
      id: agent.id,
      uuid: agent.uuid,
      nom: agent.nom,
      prenom: agent.prenom,
      email: agent.users?.email || null,
      role: agent.roles?.name || null,
      direction_id: agent.direction_id,
      departement_id: agent.departement_id,
      service_id: agent.service_id,
      direction: agent.directions?.nom || null,
      departement: agent.departements?.nom || null,
      service: agent.services?.nom || null,
      delegations: [delegationInfo],
    });
  }

  return Array.from(byPrincipal.values())
    .sort((a, b) => String(`${a.nom || ""} ${a.prenom || ""}`).localeCompare(String(`${b.nom || ""} ${b.prenom || ""}`)))
    .slice(0, take);
};
exports.getOne = async (user, idOrUuid, options = {}) => {
  const where = isNumericId(idOrUuid) ? { id: Number(idOrUuid) } : { uuid: String(idOrUuid) };

  const demande = await prisma.demandes_paiement.findFirst({
    where: { ...where, deleted_at: null },
    include: {
      agents_demandes_paiement_demandeur_idToagents: {
        include: { users: true, directions: true, departements: true, services: true, roles: true },
      },
      agents_demandes_paiement_created_by_idToagents: {
        include: { users: true, directions: true, departements: true, services: true, roles: true },
      },
      agents_demandes_paiement_acheteur_idToagents: {
        include: { users: true, directions: true, departements: true, services: true, roles: true },
      },
      agents_demandes_paiement_achat_decision_par_idToagents: {
        include: { users: true, roles: true },
      },
      lignes_budgetaires: true,
      agents_demandes_paiement_ligne_budgetaire_assignee_par_idToagents: { include: { users: true, roles: true } },
      demande_items: true,
      conditions_paiement: { orderBy: { id: "asc" } },
      validation_steps: {
        orderBy: { level: "asc" },
        include: {
          agents_validation_steps_validator_idToagents: { include: { users: true } },
          agents_validation_steps_validated_by_idToagents: { include: { users: true } },
        },
      },
      documents: true,
      receptions: true,
      paiements: { include: { lignes_budgetaires: true } },
    },
  });

  const agent = await getAgentFromUser(user);
  const returnWorkflow = await buildReturnWorkflowContext({ user, agent, demande });
  assertCanReadDemande({
    demande: { ...demande, return_workflow: returnWorkflow },
    user,
    agent,
  });

  const result = {
    ...demande,
    return_workflow: returnWorkflow,
  };
  if (options?.sanitize === false) return result;

  const currentValidationAccess = await validationService.getCurrentUserValidationAccess({
    demande: result,
    userId: getUserIdFromToken(user),
  });
  const validationAccess = currentValidationAccess
    ? {
        ...currentValidationAccess,
        can_approve: currentValidationAccess.can_act && hasPermission(user, P.VALIDATION_APPROVE),
        can_reject: currentValidationAccess.can_act && hasPermission(user, P.VALIDATION_REJECT),
        can_return:
          currentValidationAccess.can_act &&
          hasPermission(user, P.VALIDATION_RETURN_FOR_MODIFICATION),
      }
    : null;

  const sanitized = await sanitizeDemandeForViewer(result, user, agent);
  return { ...sanitized, current_validation_access: validationAccess };
};
exports.update = async (user, idOrUuid, payload) => {
  const demande = await exports.getOne(user, idOrUuid, { sanitize: false });

  const {
    canEditAsDirector = false,
    isOwner = false,
    agent: actorAgent,
  } = await assertCanEditDemande({
    user,
    demande,
    action: "Modification",
    allowDirectorStage: true,
  });

  const validationActions = await prisma.validation_steps.count({
    where: {
      demande_id: demande.id,
      status: { in: ["valide", "rejete", "rejetee", "retour_modification", "a_modifier"] },
    },
  });

  const statut = String(demande.statut || "").toLowerCase();
  const isEditableStage = statut === "a_modifier";
  const ownerCanEditBeforeValidation = isOwner && validationActions === 0;

  if (!isEditableStage && !canEditAsDirector && !ownerCanEditBeforeValidation) {
    throw withStatusCode(new Error("Demande verrouillee (soumise)"), 409);
  }
  if (statut !== "a_modifier" && validationActions > 0 && !canEditAsDirector) {
    throw withStatusCode(new Error("Demande verrouillee (engagee)"), 409);
  }

  const items = Array.isArray(payload.items) ? payload.items : [];
  let itemsSummary = { totalItems: 0, hasPricedItems: false };

  let nextMontantBrut = payload.montant !== undefined ? payload.montant : demande.montant;
  if (items.length > 0) {
    const { total: totalItems, hasPricedItems } = computeItemsTotal(items);
    itemsSummary = { totalItems, hasPricedItems };
    if (hasPricedItems) nextMontantBrut = totalItems;
  }

  const nextRemiseType = payload.remise_type !== undefined ? payload.remise_type : demande.remise_type;
  const nextRemiseValeur = payload.remise_valeur !== undefined ? payload.remise_valeur : demande.remise_valeur;
  const remiseCalc = computeMontantNet({
    montantBrut: nextMontantBrut,
    remise_type: nextRemiseType,
    remise_valeur: nextRemiseValeur,
  });

  if (payload.conditions_paiement_custom !== undefined && payload.conditions_paiement_mode !== undefined) {
    throw withStatusCode(new Error("Fournir soit conditions_paiement_mode, soit conditions_paiement_custom"), 400);
  }

  const nextDafCritere4 =
    payload.daf_critere4 !== undefined ? normalizeDafCritere4(payload.daf_critere4) : demande.daf_critere4;

  const beneficiaireFinal = payload.beneficiaire ?? demande.beneficiaire;
  if (!beneficiaireFinal) throw new Error("beneficiaire requis");

  const updated = await prisma.$transaction(async (tx) => {
    const updatedDemande = await tx.demandes_paiement.update({
      where: { id: demande.id },
      data: {
        motif: payload.motif ?? demande.motif,
        description: payload.description ?? demande.description,
        montant: String(nextMontantBrut),
        remise_type: remiseCalc.remise_type,
        remise_valeur: remiseCalc.remise_valeur != null ? String(remiseCalc.remise_valeur) : null,
        montant_net: String(remiseCalc.montant_net),
        devise: payload.devise ?? demande.devise,
        taux_change: payload.taux_change ?? demande.taux_change,
        montant_base: payload.montant_base ?? demande.montant_base,
        beneficiaire: beneficiaireFinal,
        remarque: payload.remarque ?? demande.remarque,
        direction_id: payload.direction_id ?? demande.direction_id,
        departement_id: payload.departement_id ?? demande.departement_id,
        service_id: payload.service_id ?? demande.service_id,
        budget_prevu: payload.budget_prevu ?? demande.budget_prevu,
        budget_disponible: payload.budget_disponible ?? demande.budget_disponible,
        paiement_immediat: payload.paiement_immediat ?? demande.paiement_immediat,
        validation_oci: payload.validation_oci ?? demande.validation_oci,
        daf_critere4: nextDafCritere4,
        updated_at: new Date(),
      },
    });

    if (Array.isArray(payload.items)) {
      const existingItems = await tx.demande_items.findMany({
        where: { demande_id: demande.id },
        select: { id: true },
      });

      const incomingIds = new Set(items.filter((it) => it.id).map((it) => Number(it.id)));
      const toDelete = existingItems.filter((it) => !incomingIds.has(Number(it.id)));

      if (toDelete.length > 0) {
        await tx.demande_items.deleteMany({
          where: { id: { in: toDelete.map((it) => it.id) } },
        });
      }

      for (const it of items) {
        const designation = String(it?.designation ?? "").trim();
        if (!designation) continue;
        const quantite = it?.quantite != null && String(it.quantite).trim() !== "" ? Number(it.quantite) : 1;
        const prix_unitaire = it?.prix_unitaire != null && String(it.prix_unitaire).trim() !== "" ? Number(it.prix_unitaire) : null;
        const total_ligne =
          Number.isFinite(quantite) && Number.isFinite(prix_unitaire) ? Number(quantite) * Number(prix_unitaire) : null;

        if (it.id) {
          // L'article doit appartenir à CETTE demande (sinon IDOR sur les articles d'autres demandes — audit release 2026-11-16, I1).
          const updated = await tx.demande_items.updateMany({
            where: { id: Number(it.id), demande_id: demande.id },
            data: {
              designation,
              quantite: quantite || 1,
              prix_unitaire: prix_unitaire != null ? String(prix_unitaire) : null,
              unite: it?.unite ? String(it.unite).trim() : null,
              specifications: it?.specifications ? String(it.specifications).trim() : null,
              total_ligne: total_ligne != null ? String(total_ligne) : null,
            },
          });
          if (updated.count !== 1) {
            throw withStatusCode(new Error("Article invalide pour cette demande"), 400);
          }
        } else {
          await tx.demande_items.create({
            data: {
              uuid: uuidv4(),
              demande_id: demande.id,
              designation,
              quantite: quantite || 1,
              prix_unitaire: prix_unitaire != null ? String(prix_unitaire) : null,
              unite: it?.unite ? String(it.unite).trim() : null,
              specifications: it?.specifications ? String(it.specifications).trim() : null,
              total_ligne: total_ligne != null ? String(total_ligne) : null,
            },
          });
        }
      }
    }
    if (statut === "a_modifier") {
      const steps = await tx.validation_steps.findMany({
        where: { demande_id: demande.id },
        orderBy: { level: "asc" },
      });
      const retourStep = findReturnStep(steps);
      const directionDirector =
        normalizeRoleName(retourStep?.role_name) === "DAF"
          ? await resolveDirectionDirectorAgent(tx, demande.direction_id)
          : null;
      const resolution = resolveReturnTarget({
        steps,
        returnStep: retourStep,
        demandeurId: demande.demandeur_id,
        directionDirectorAgentId: directionDirector?.id,
      });

      if (retourStep?.level && resolution) {
        const retourLevel = Number(retourStep.level);
        const target = resolution.targetStep;

        if (target) {
          const targetLevel = Number(target.level);
          await tx.validation_steps.updateMany({
            where: {
              demande_id: demande.id,
              level: { gte: targetLevel, lt: retourLevel },
            },
            data: {
              status: "bloque",
              validated_by_id: null,
              validated_at: null,
              signature_url: null,
              signature_provider: null,
              signature_request_id: null,
              signature_request_user_id: null,
              signature_status: null,
              signature_payload: null,
              commentaire: null,
              updated_at: new Date(),
            },
          });

          await tx.validation_steps.update({
            where: { id: retourStep.id },
            data: { status: "bloque", updated_at: new Date() },
          });

          await tx.validation_steps.update({
            where: { id: target.id },
            data: {
              status: "en_attente",
              validated_by_id: null,
              validated_at: null,
              signature_url: null,
              commentaire: null,
              updated_at: new Date(),
            },
          });

          if (target.role_name) {
            await tx.demandes_paiement.update({
              where: { id: demande.id },
              data: { statut: toStageStatus(target.role_name), updated_at: new Date() },
            });
          }
        } else {
          const isDafReturn = normalizeRoleName(retourStep.role_name) === "DAF";
          if (isDafReturn) {
            const directorStep = steps
              .filter(
                (step) =>
                  Number(step.level) < retourLevel &&
                  normalizeRoleName(step.role_name) === "DIRECTEUR"
              )
              .sort((a, b) => Number(b.level) - Number(a.level))[0];

            if (directorStep && String(directorStep.status || "").toLowerCase() !== "valide") {
              await tx.validation_steps.update({
                where: { id: directorStep.id },
                data: {
                  status: "valide",
                  validated_by_id:
                    directorStep.validated_by_id != null
                      ? Number(directorStep.validated_by_id)
                      : actorAgent?.id != null
                        ? Number(actorAgent.id)
                        : directorStep.validator_id != null
                          ? Number(directorStep.validator_id)
                          : null,
                  validated_at: directorStep.validated_at || new Date(),
                  commentaire:
                    directorStep.commentaire ||
                    "Validation maintenue apres correction du retour DAF",
                  updated_at: new Date(),
                },
              });
            }
          }

          await tx.validation_steps.update({
            where: { id: retourStep.id },
            data: {
              status: "en_attente",
              validated_by_id: null,
              validated_at: null,
              signature_url: null,
              signature_provider: null,
              signature_request_id: null,
              signature_request_user_id: null,
              signature_status: null,
              signature_payload: null,
              commentaire: null,
              updated_at: new Date(),
            },
          });

          await tx.validation_steps.updateMany({
            where: { demande_id: demande.id, level: { gt: retourLevel } },
            data: { status: "bloque", updated_at: new Date() },
          });

          if (retourStep.role_name) {
            await tx.demandes_paiement.update({
              where: { id: demande.id },
              data: { statut: toStageStatus(retourStep.role_name), updated_at: new Date() },
            });
          }
        }
      }
    }

    const totalForConditions =
      updatedDemande.montant_net != null ? updatedDemande.montant_net : updatedDemande.montant;

    if (payload.conditions_paiement_mode !== undefined || payload.conditions_paiement_custom !== undefined) {
      const paidOrLinked = await tx.conditions_paiement.count({
        where: {
          demande_id: demande.id,
          OR: [{ paiement_id: { not: null } }, { statut: { in: ["paye", "payee", "regle", "reglee"] } }],
        },
      });
      if (paidOrLinked > 0) throw withStatusCode(new Error("Conditions de paiement deja engagees"), 409);

      const hasCustom = payload.conditions_paiement_custom !== undefined;
      if (hasCustom && !Array.isArray(payload.conditions_paiement_custom)) {
        throw withStatusCode(new Error("conditions_paiement_custom invalide"), 400);
      }
      const customTranches = Array.isArray(payload.conditions_paiement_custom) ? payload.conditions_paiement_custom : null;

      let conditions = [];
      if (hasCustom) {
        if (customTranches) {
          assertTranchesSumTo100(totalForConditions, customTranches);
        } else {
          throw withStatusCode(new Error("conditions_paiement_custom invalide"), 400);
        }
        conditions = buildCustomPaiementConditions({ total: totalForConditions, tranches: customTranches });
      } else {
        const paiementMode = normalizePaiementMode(payload.conditions_paiement_mode);
        if (!paiementMode) {
          throw withStatusCode(
            new Error("Condition de paiement invalide (attendu: 70/30, 50/50, 100/100)"),
            400
          );
        }
        conditions = buildPaiementConditions({ total: totalForConditions, mode: paiementMode });
      }

      await tx.conditions_paiement.deleteMany({
        where: {
          demande_id: demande.id,
          source: "DEMANDEUR",
          paiement_id: null,
          statut: "prevu",
        },
      });

      if (conditions.length > 0) {
        await tx.conditions_paiement.createMany({
          data: conditions.map((c, idx) => ({
            uuid: uuidv4(),
            demande_id: demande.id,
            source: "DEMANDEUR",
            label: c.label || `Tranche ${idx + 1}`,
            pourcentage: c.pourcentage,
            montant_prevu: c.montant_prevu,
            date_echeance: null,
            condition_texte: c.condition_texte,
            statut: "prevu",
            paiement_id: null,
            created_at: new Date(),
            updated_at: new Date(),
          })),
        });
      }
    }

    const shouldRecalcConditions =
      payload.montant !== undefined ||
      payload.remise_type !== undefined ||
      payload.remise_valeur !== undefined ||
      Array.isArray(payload.items);

    if (shouldRecalcConditions) {
      const prevus = await tx.conditions_paiement.findMany({
        where: { demande_id: demande.id, source: "DEMANDEUR", statut: "prevu", paiement_id: null },
      });

      for (const c of prevus) {
        if (c.pourcentage != null) {
          const nextMontantPrevu = (Number(totalForConditions) * Number(c.pourcentage)) / 100;
          await tx.conditions_paiement.update({
            where: { id: c.id },
            data: { montant_prevu: nextMontantPrevu, updated_at: new Date() },
          });
        }
      }
    }

    return tx.demandes_paiement.findUnique({
      where: { id: updatedDemande.id },
      include: {
        validation_steps: { orderBy: { level: "asc" } },
        lignes_budgetaires: true,
        agents_demandes_paiement_ligne_budgetaire_assignee_par_idToagents: { include: { users: true, roles: true } },
      },
    });
  });

  try {
    const actorUserId = getUserIdFromToken(user);
    const ctx = await resolveStakeholderUserIds({
      demandeId: updated.id,
      demande,
      excludeUserId: actorUserId,
    });

    if (ctx?.recipients?.length) {
      const demandeUuid = ctx?.demande?.uuid || demande?.uuid || null;
      const label = demandeUuid ? ` (${demandeUuid})` : "";
      await Promise.allSettled(
        ctx.recipients.map((uid) =>
          notifications.createNotification({
            user_id: uid,
            type: "demande_updated",
            demande_id: updated.id,
            message: `La demande${label} a été modifiée.`,
            meta: { demandeUuid, action: "updated" },
            sendEmailNow: true,
          })
        )
      );
    }
  } catch {
    // ignore notification errors
  }

  try {
    const actorUserId = getUserIdFromToken(user);
    const pendingStep = (updated?.validation_steps || []).find(
      (step) => String(step?.status || "").toLowerCase() === "en_attente"
    );
    const userIds = new Set([Number(actorUserId)]);

    if (pendingStep?.validator_id) {
      const validator = await prisma.agents.findUnique({
        where: { id: Number(pendingStep.validator_id) },
        select: { user_id: true },
      });
      if (validator?.user_id) userIds.add(Number(validator.user_id));
    }

    await Promise.allSettled(
      Array.from(userIds)
        .filter((id) => Number.isFinite(id) && id > 0)
        .map((id) => realtime.emitPendingStatus(id))
    );
  } catch {
    // ignore realtime errors
  }

  return updated;
};
exports.softDelete = async (user, idOrUuid) => {
  const demande = await exports.getOne(user, idOrUuid, { sanitize: false });
  const editAccess = await assertCanEditDemande({ user, demande, action: "Annulation" });
  const isReturnCancellation =
    String(demande?.statut || "").toLowerCase() === "a_modifier" &&
    (editAccess?.canEditAsReturnTarget || editAccess?.isAdmin);

  const engaged = await prisma.validation_steps.count({
    where: {
      demande_id: demande.id,
      status: { notIn: ["en_attente", "bloque"] },
    },
  });
  if (engaged > 0 && !isReturnCancellation) {
    throw withStatusCode(new Error("Suppression interdite: validation deja engagee"), 409);
  }

  await prisma.demandes_paiement.update({
    where: { id: demande.id },
    data: { deleted_at: new Date(), updated_at: new Date() },
  });

  try {
    const actorUserId = getUserIdFromToken(user);
    const ctx = await resolveStakeholderUserIds({
      demandeId: demande.id,
      demande,
      excludeUserId: actorUserId,
    });

    if (ctx?.recipients?.length) {
      const demandeUuid = ctx?.demande?.uuid || demande?.uuid || null;
      const label = demandeUuid ? ` (${demandeUuid})` : "";
      await Promise.allSettled(
        ctx.recipients.map((uid) =>
          notifications.createNotification({
            user_id: uid,
            type: "demande_cancelled",
            demande_id: demande.id,
            message: `La demande${label} a été annulée.`,
            meta: { demandeUuid, action: "cancelled" },
            sendEmailNow: true,
          })
        )
      );
    }

    const realtimeUserIds = new Set([
      Number(actorUserId),
      ...(ctx?.recipients || []).map(Number),
    ]);
    await Promise.allSettled(
      Array.from(realtimeUserIds)
        .filter((id) => Number.isFinite(id) && id > 0)
        .map((id) => realtime.emitPendingStatus(id))
    );
  } catch {
    // ignore notification errors
  }

  return true;
};

exports.listAcheteurCandidates = async (user, idOrUuid) => {
  const actorUserId = getUserIdFromToken(user);
  if (!actorUserId) throw withStatusCode(new Error("Unauthorized"), 401);

  const actorAgent = await getAgentFromUser(user);
  const where = isNumericId(idOrUuid) ? { id: Number(idOrUuid) } : { uuid: String(idOrUuid) };
  const demande = await prisma.demandes_paiement.findFirst({
    where: { ...where, deleted_at: null },
    select: { id: true, uuid: true, direction_id: true, acheteur_id: true, achat_requis: true, statut: true },
  });
  if (!demande) throw withStatusCode(new Error("Demande introuvable"), 404);
  if (demande.achat_requis === false) {
    throw withStatusCode(new Error("Affectation acheteur impossible: aucun achat necessaire"), 409);
  }
  if (isAchatAssignmentLocked(demande?.statut)) {
    throw withStatusCode(new Error("Affectation acheteur verrouillee: achat deja effectue"), 409);
  }

  const canAssign = await canAssignAcheteurForDemande({ user, agent: actorAgent, demande });
  if (!canAssign) throw withStatusCode(new Error("Affectation acheteur non autorisee"), 403);

  if (!demande.direction_id) {
    return { demande_id: demande.id, demande_uuid: demande.uuid, direction_id: null, acheteurs: [] };
  }

  const rows = await prisma.agents.findMany({
    where: {
      deleted_at: null,
      direction_id: Number(demande.direction_id),
      OR: [
        { roles: { is: { name: "ACHETEUR" } } },
        { users: { user_roles: { some: { roles: { name: "ACHETEUR" } } } } },
      ],
    },
    select: {
      id: true,
      nom: true,
      prenom: true,
      matricule: true,
      direction_id: true,
      roles: { select: { name: true } },
      users: {
        select: {
          id: true,
          email: true,
          user_roles: { select: { roles: { select: { name: true } } } },
        },
      },
    },
    orderBy: [{ nom: "asc" }, { prenom: "asc" }, { id: "asc" }],
  });

  return {
    demande_id: demande.id,
    demande_uuid: demande.uuid,
    direction_id: Number(demande.direction_id),
    acheteurs: rows.map((a) => {
      const roles = Array.from(
        new Set(
          [
            a?.roles?.name,
            ...(a?.users?.user_roles || []).map((ur) => ur?.roles?.name).filter(Boolean),
          ]
            .map(normalizeRoleName)
            .filter(Boolean)
        )
      );
      return {
        id: a.id,
        nom: a.nom,
        prenom: a.prenom,
        matricule: a.matricule,
        email: a?.users?.email || null,
        roles,
        is_assigned: Number(demande.acheteur_id || 0) === Number(a.id),
      };
    }),
  };
};

exports.assignAcheteur = async (user, idOrUuid, payload = {}) => {
  const actorUserId = getUserIdFromToken(user);
  if (!actorUserId) throw withStatusCode(new Error("Unauthorized"), 401);

  const actorAgent = await getAgentFromUser(user);
  const where = isNumericId(idOrUuid) ? { id: Number(idOrUuid) } : { uuid: String(idOrUuid) };
  const demande = await prisma.demandes_paiement.findFirst({
    where: { ...where, deleted_at: null },
    include: {
      agents_demandes_paiement_acheteur_idToagents: { include: { users: true, roles: true } },
      agents_demandes_paiement_demandeur_idToagents: { include: { users: true } },
    },
  });
  if (!demande) throw withStatusCode(new Error("Demande introuvable"), 404);
  if (demande.achat_requis === false) {
    throw withStatusCode(new Error("Affectation acheteur impossible: aucun achat necessaire"), 409);
  }
  if (isAchatAssignmentLocked(demande?.statut)) {
    throw withStatusCode(new Error("Affectation acheteur verrouillee: achat deja effectue"), 409);
  }

  const canAssign = await canAssignAcheteurForDemande({ user, agent: actorAgent, demande });
  if (!canAssign) throw withStatusCode(new Error("Affectation acheteur non autorisee"), 403);

  const hasPaiement = await prisma.paiements.count({ where: { demande_id: Number(demande.id) } });
  if (hasPaiement <= 0) {
    throw withStatusCode(new Error("Affectation acheteur possible uniquement apres paiement"), 409);
  }

  const acheteurIdRaw = payload?.acheteur_id;
  const clearRequested =
    acheteurIdRaw == null ||
    acheteurIdRaw === "" ||
    String(acheteurIdRaw).trim().toLowerCase() === "null";

  let acheteurId = null;
  let acheteurAgent = null;
  if (!clearRequested) {
    acheteurId = Number(acheteurIdRaw);
    if (!Number.isFinite(acheteurId) || acheteurId <= 0) {
      throw withStatusCode(new Error("acheteur_id invalide"), 400);
    }
    acheteurAgent = await prisma.agents.findFirst({
      where: { id: Number(acheteurId), deleted_at: null },
      include: {
        roles: true,
        users: { include: { user_roles: { include: { roles: true } } } },
      },
    });
    if (!acheteurAgent) throw withStatusCode(new Error("Acheteur introuvable"), 404);
    if (
      demande.direction_id != null &&
      acheteurAgent.direction_id != null &&
      Number(acheteurAgent.direction_id) !== Number(demande.direction_id)
    ) {
      throw withStatusCode(new Error("L'acheteur doit appartenir a la meme direction"), 400);
    }
    if (!hasRoleNamed({ agent: acheteurAgent }, "ACHETEUR")) {
      throw withStatusCode(new Error("Le profil selectionne n'a pas le role ACHETEUR"), 400);
    }
  }

  const updated = await prisma.demandes_paiement.update({
    where: { id: Number(demande.id) },
    data: {
      acheteur_id: clearRequested ? null : Number(acheteurId),
      updated_at: new Date(),
    },
    include: {
      agents_demandes_paiement_acheteur_idToagents: {
        include: { users: true, roles: true, directions: true, departements: true, services: true },
      },
    },
  });

  try {
    const actorAgentUserId = actorAgent?.users?.id || null;
    const prevAcheteurUserId = demande?.agents_demandes_paiement_acheteur_idToagents?.users?.id || null;
    const nextAcheteurUserId = updated?.agents_demandes_paiement_acheteur_idToagents?.users?.id || null;
    const prevAcheteurId = demande?.acheteur_id != null ? Number(demande.acheteur_id) : null;
    const nextAcheteurId = updated?.acheteur_id != null ? Number(updated.acheteur_id) : null;
    const hasChanged = prevAcheteurId !== nextAcheteurId;

    if (
      hasChanged &&
      prevAcheteurUserId &&
      Number(prevAcheteurUserId) !== Number(actorAgentUserId) &&
      Number(prevAcheteurUserId) !== Number(nextAcheteurUserId || 0)
    ) {
      await notifications.createNotification({
        user_id: Number(prevAcheteurUserId),
        type: "demande_acheteur_retire",
        demande_id: Number(updated.id),
        message: `Vous n'etes plus acheteur assigne pour la demande ${updated.uuid || updated.id}.`,
        meta: { demandeUuid: updated.uuid || null, acheteurId: prevAcheteurId },
        sendEmailNow: true,
      });
    }

    if (
      hasChanged &&
      nextAcheteurUserId &&
      Number(nextAcheteurUserId) !== Number(actorAgentUserId)
    ) {
      await notifications.createNotification({
        user_id: Number(nextAcheteurUserId),
        type: "demande_acheteur_assigne",
        demande_id: Number(updated.id),
        message: `Vous etes desormais acheteur assigne pour la demande ${updated.uuid || updated.id}.`,
        meta: { demandeUuid: updated.uuid || null, acheteurId: updated.acheteur_id || null },
        sendEmailNow: true,
      });
    }
  } catch {
    // ignore notification errors
  }

  return updated;
};

exports.confirmAchat = async (user, idOrUuid, payload = {}, files = []) => {
  const actorUserId = getUserIdFromToken(user);
  if (!actorUserId) throw withStatusCode(new Error("Unauthorized"), 401);
  if (!Array.isArray(files) || files.length === 0) {
    throw withStatusCode(new Error("Au moins une preuve d'achat est requise"), 400);
  }

  const actorAgent = await getAgentFromUser(user);
  if (!hasRoleNamed({ agent: actorAgent }, "ACHETEUR")) {
    throw withStatusCode(new Error("Action reservee au role ACHETEUR"), 403);
  }

  const fallbackTypeDocument = normalizeAchatDocType(payload?.type_document || "preuve_achat");
  const typeDocumentList = normalizeAchatDocTypeList(
    payload?.type_documents ?? payload?.["type_documents[]"]
  );
  if (!typeDocumentList.length && !isAllowedAchatDocType(fallbackTypeDocument)) {
    throw withStatusCode(new Error("Type de document achat invalide"), 400);
  }
  if (typeDocumentList.length && typeDocumentList.length !== files.length) {
    throw withStatusCode(
      new Error("Nombre de types de documents invalide par rapport aux fichiers envoyes"),
      400
    );
  }
  const commentaire = payload?.commentaire != null ? String(payload.commentaire).trim() : "";

  const where = isNumericId(idOrUuid) ? { id: Number(idOrUuid) } : { uuid: String(idOrUuid) };
  const now = new Date();
  const result = await prisma.$transaction(async (tx) => {
    const demande = await tx.demandes_paiement.findFirst({
      where: { ...where, deleted_at: null },
      include: {
        agents_demandes_paiement_demandeur_idToagents: { include: { users: true } },
      },
    });
    if (!demande) throw withStatusCode(new Error("Demande introuvable"), 404);

    if (demande.achat_requis === false) {
      throw withStatusCode(new Error("Cette demande a ete declaree sans achat necessaire"), 409);
    }

    if (
      actorAgent?.direction_id == null ||
      demande?.direction_id == null ||
      Number(actorAgent.direction_id) !== Number(demande.direction_id)
    ) {
      throw withStatusCode(new Error("Action non autorisee sur cette direction"), 403);
    }

    const statut = String(demande?.statut || "").toLowerCase();
    if (!ACHAT_PENDING_STATUTS.has(statut)) {
      if (statut === "achat_effectue") {
        throw withStatusCode(new Error("Achat deja confirme pour cette demande"), 409);
      }
      throw withStatusCode(new Error("La demande n'est pas dans une phase d'achat"), 409);
    }

    if (demande?.acheteur_id != null && Number(demande.acheteur_id) !== Number(actorAgent.id)) {
      throw withStatusCode(
        new Error("Un autre acheteur a deja pris en charge cette demande"),
        409
      );
    }

    const claimed = await tx.demandes_paiement.updateMany({
      where: { id: Number(demande.id), achat_requis: null },
      data: {
        achat_requis: true,
        achat_decision_par_id: Number(actorAgent.id),
        achat_decision_at: now,
        achat_decision_commentaire: commentaire || null,
        updated_at: now,
      },
    });
    if (claimed.count !== 1) {
      const current = await tx.demandes_paiement.findUnique({
        where: { id: Number(demande.id) },
        select: { achat_requis: true },
      });
      if (current?.achat_requis === false) {
        throw withStatusCode(new Error("Cette demande a ete declaree sans achat necessaire"), 409);
      }
      throw withStatusCode(new Error("Une decision d'achat a deja ete enregistree"), 409);
    }

    const createdDocuments = [];
    for (const [idx, f] of files.entries()) {
      const typeDocument = typeDocumentList[idx] || fallbackTypeDocument;
      if (!isAllowedAchatDocType(typeDocument)) {
        throw withStatusCode(new Error("Type de document achat invalide"), 400);
      }
      const created = await tx.documents.create({
        data: {
          uuid: uuidv4(),
          demande_id: Number(demande.id),
          reception_id: null,
          paiement_id: null,
          type_document: typeDocument,
          url: `/uploads/${f.filename}`,
          nom_fichier: f.originalname || f.filename || "preuve_achat",
          format: f.mimetype || null,
          taille: f.size != null ? BigInt(f.size) : null,
          upload_by_id: Number(actorAgent.id),
          created_at: now,
        },
      });
      createdDocuments.push(created);
    }

    const updated = await tx.demandes_paiement.update({
      where: { id: Number(demande.id) },
      data: {
        acheteur_id: Number(actorAgent.id),
        statut: "achat_effectue",
        updated_at: new Date(),
      },
      include: {
        agents_demandes_paiement_acheteur_idToagents: {
          include: { users: true, roles: true, directions: true, departements: true, services: true },
        },
      },
    });

    return { demande, updated, createdDocuments };
  });

  try {
    const actorDisplay = [actorAgent?.prenom, actorAgent?.nom].filter(Boolean).join(" ").trim() || "Acheteur";
    const ctx = await resolveStakeholderUserIds({
      demandeId: result.updated.id,
      demande: result.demande,
      excludeUserId: actorUserId,
    });

    const directionAcheteurs = await prisma.agents.findMany({
      where: {
        deleted_at: null,
        direction_id: result?.demande?.direction_id != null ? Number(result.demande.direction_id) : -1,
        OR: [
          { roles: { is: { name: "ACHETEUR" } } },
          { users: { user_roles: { some: { roles: { name: "ACHETEUR" } } } } },
        ],
      },
      select: { users: { select: { id: true } } },
    });

    const achatRecipientIds = Array.from(
      new Set(
        directionAcheteurs
          .map((a) => a?.users?.id)
          .filter((id) => id != null && Number(id) !== Number(actorUserId))
      )
    );

    const recipients = Array.from(
      new Set([...(ctx?.recipients || []), ...achatRecipientIds].filter(Boolean))
    );

    if (recipients.length > 0) {
      await Promise.allSettled(
        recipients.map((uid) =>
          notifications.createNotification({
            user_id: Number(uid),
            type: "achat_effectue",
            demande_id: Number(result.updated.id),
            message: `Achat confirme sur la demande ${result.updated.uuid || result.updated.id} par ${actorDisplay}.`,
            meta: {
              demandeUuid: result.updated.uuid || null,
              acheteurId: Number(actorAgent.id),
              acheteurNom: actorDisplay,
              documentsCount: result.createdDocuments.length,
              commentaire: commentaire || null,
            },
            sendEmailNow: true,
          })
        )
      );
    }

  } catch {
    // ignore notification errors
  }

  try {
    if (actorUserId) {
      await realtime.emitAchatPendingStatus(Number(actorUserId));
    }
  } catch {
    // ignore realtime errors
  }

  return {
    demande: result.updated,
    documents: result.createdDocuments,
    confirmed_by: {
      id: Number(actorAgent.id),
      nom: actorAgent?.nom || null,
      prenom: actorAgent?.prenom || null,
    },
  };
};

exports.confirmAchatNotRequired = async (user, idOrUuid, payload = {}) => {
  const actorUserId = getUserIdFromToken(user);
  if (!actorUserId) throw withStatusCode(new Error("Unauthorized"), 401);

  const actorAgent = await getAgentFromUser(user);
  const where = isNumericId(idOrUuid) ? { id: Number(idOrUuid) } : { uuid: String(idOrUuid) };
  const commentaire = payload?.commentaire != null ? String(payload.commentaire).trim() : "";

  const result = await prisma.$transaction(async (tx) => {
    const demande = await tx.demandes_paiement.findFirst({
      where: { ...where, deleted_at: null },
      include: {
        agents_demandes_paiement_demandeur_idToagents: { include: { users: true } },
        agents_demandes_paiement_achat_decision_par_idToagents: { include: { users: true } },
      },
    });
    if (!demande) throw withStatusCode(new Error("Demande introuvable"), 404);

    const roles = userEffectiveRoles(user, actorAgent);
    const isAdmin = isAdminUser({ tokenRoles: user?.roles, agentRoleName: actorAgent?.roles?.name });
    const isOwner = Number(demande.demandeur_id) === Number(actorAgent.id);
    const isAcheteurSameDirection =
      roles.includes("ACHETEUR") &&
      actorAgent?.direction_id != null &&
      demande?.direction_id != null &&
      Number(actorAgent.direction_id) === Number(demande.direction_id);
    const canActAsDirector = await canAssignAcheteurForDemande({ user, agent: actorAgent, demande });

    if (!isAdmin && !isOwner && !isAcheteurSameDirection && !canActAsDirector) {
      throw withStatusCode(new Error("Decision d'achat non autorisee"), 403);
    }

    const statut = String(demande?.statut || "").toLowerCase();
    if (["rejete", "rejetee", "cloture", "cloturee"].includes(statut)) {
      throw withStatusCode(new Error("Decision d'achat impossible pour cette demande"), 409);
    }
    if (demande.achat_requis === true || statut === "achat_effectue") {
      throw withStatusCode(new Error("Un achat a deja ete confirme pour cette demande"), 409);
    }
    const eligibleStatuts = new Set([
      "approuvee",
      "en_attente_paiement",
      "paye",
      "payee",
      "receptionnee",
    ]);
    if (!eligibleStatuts.has(statut)) {
      throw withStatusCode(new Error("Demande non eligible pour une decision d'achat"), 409);
    }
    if (demande.achat_requis === false) {
      return { demande, alreadyConfirmed: true };
    }

    const pendingValidations = await tx.validation_steps.count({
      where: { demande_id: Number(demande.id), status: { not: "valide" } },
    });
    if (pendingValidations > 0) {
      throw withStatusCode(new Error("Demande non eligible: validations incompletes"), 409);
    }

    const now = new Date();
    const claimed = await tx.demandes_paiement.updateMany({
      where: { id: Number(demande.id), achat_requis: null },
      data: {
        achat_requis: false,
        achat_decision_par_id: Number(actorAgent.id),
        achat_decision_at: now,
        achat_decision_commentaire: commentaire || null,
        updated_at: now,
      },
    });
    if (claimed.count !== 1) {
      const current = await tx.demandes_paiement.findUnique({
        where: { id: Number(demande.id) },
        select: { achat_requis: true },
      });
      if (current?.achat_requis === true) {
        throw withStatusCode(new Error("Un achat a deja ete confirme pour cette demande"), 409);
      }
      throw withStatusCode(new Error("Une decision d'achat a deja ete enregistree"), 409);
    }

    const updated = await tx.demandes_paiement.findUnique({
      where: { id: Number(demande.id) },
      include: {
        agents_demandes_paiement_achat_decision_par_idToagents: {
          include: { users: true, roles: true },
        },
      },
    });
    return { demande: updated, previous: demande, alreadyConfirmed: false };
  });

  if (result.alreadyConfirmed) return result.demande;

  try {
    const actorDisplay = [actorAgent?.prenom, actorAgent?.nom].filter(Boolean).join(" ").trim() || "Utilisateur";
    const ctx = await resolveStakeholderUserIds({
      demandeId: result.demande.id,
      demande: result.previous,
      excludeUserId: actorUserId,
    });
    const acheteurUserIds = await resolveDirectionAcheteurUserIds(result.demande.direction_id, actorUserId);
    const recipients = Array.from(new Set([...(ctx?.recipients || []), ...acheteurUserIds]));
    await Promise.allSettled(
      recipients.map((uid) =>
        notifications.createNotification({
          user_id: Number(uid),
          type: "achat_non_requis",
          demande_id: Number(result.demande.id),
          message: `Aucun achat n'est necessaire pour la demande ${result.demande.uuid || result.demande.id}. Decision par ${actorDisplay}.`,
          meta: {
            demandeUuid: result.demande.uuid || null,
            achatRequis: false,
            decisionParId: Number(actorAgent.id),
            commentaire: commentaire || null,
          },
          sendEmailNow: true,
        })
      )
    );
    const realtimeUserIds = Array.from(new Set([Number(actorUserId), ...acheteurUserIds]));
    await Promise.allSettled(
      realtimeUserIds.map((uid) => realtime.emitAchatPendingStatus(Number(uid)))
    );
  } catch {
    // ignore notification and realtime errors
  }

  return result.demande;
};

exports.closeDemande = async (user, idOrUuid) => {
  const demande = await exports.getOne(user, idOrUuid, { sanitize: false });
  await assertCanEditDemande({ user, demande, action: "Cloture" });

  const statut = String(demande?.statut || "").toLowerCase();
  if (["cloture", "cloturee"].includes(statut)) return demande;

  const hasFinalReception =
    Array.isArray(demande?.receptions) &&
    demande.receptions.some(
      (r) => Boolean(r?.visa_directeur_id) && (r?.visa_daf_requis === false || Boolean(r?.visa_daf_id))
    );

  if (!hasFinalReception) {
    throw withStatusCode(new Error("Cloture interdite: reception finale non atteinte"), 409);
  }

  if (demande.achat_requis == null && statut !== "achat_effectue") {
    const err = withStatusCode(
      new Error("Veuillez confirmer que la demande ne necessite pas un achat"),
      409
    );
    err.code = "ACHAT_DECISION_REQUIRED";
    throw err;
  }

  const updated = await prisma.demandes_paiement.update({
    where: { id: demande.id },
    data: { statut: "cloture", updated_at: new Date() },
  });

  try {
    const actorUserId = getUserIdFromToken(user);
    const ctx = await resolveStakeholderUserIds({
      demandeId: demande.id,
      demande,
      excludeUserId: actorUserId,
    });

    if (ctx?.recipients?.length) {
      const demandeUuid = ctx?.demande?.uuid || demande?.uuid || null;
      const label = demandeUuid ? ` (${demandeUuid})` : "";
      await Promise.allSettled(
        ctx.recipients.map((uid) =>
          notifications.createNotification({
            user_id: uid,
            type: "demande_closed",
            demande_id: demande.id,
            message: `La demande${label} a été clôturée.`,
            meta: { demandeUuid, action: "closed" },
            sendEmailNow: true,
          })
        )
      );
    }
  } catch {
    // ignore notification errors
  }

  return updated;
};

