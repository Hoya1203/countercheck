// Turning a verdict into what happens next. A verdict is a fact; the plan is
// the decision, and the decision is where an agent is most dangerous: retrying
// a charge that already landed, or refunding a payment that never happened.
//
// The plan is conservative on purpose. Anything that moves money, or that
// cannot be undone, comes back with requires_human_approval: true.

import { VERDICT } from './verify.js';

const SOURCE_LABEL = {
  orders: 'the order service',
  payments: 'the payment ledger',
  fulfillment: 'the fulfillment feed',
  messages: 'the outbox',
};

function joinLabels(list) {
  const labels = list.map((s) => SOURCE_LABEL[s] ?? s);
  if (labels.length <= 1) return labels.join('');
  return `${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]}`;
}

export const DECISION = {
  SETTLE: 'settle',
  ADOPT: 'adopt',
  RETRY_SAFE: 'retry_safe',
  ESCALATE: 'escalate',
  COMPENSATE: 'compensate',
  HAND_OFF: 'hand_off',
};

export function reconcile(claim, result) {
  const agentThought = claim?.agent?.state ?? 'reported_success';
  const moneyInvolved = Boolean(claim?.expected?.payment);
  const base = {
    claim_id: claim?.id ?? null,
    verdict: result.verdict,
    confidence: result.confidence,
    money_involved: moneyInvolved,
    idempotency_key: claim?.ref ?? null,
  };

  const primaryReason = result.reasons.find((r) => r.source !== 'countercheck') ?? null;

  switch (result.verdict) {
    case VERDICT.VERIFIED:
      if (agentThought === 'reported_failure') {
        return {
          ...base,
          decision: DECISION.ADOPT,
          title: 'Adopt the effect that already exists',
          safe_to_retry: false,
          requires_human_approval: false,
          irreversible: false,
          actions: [{ type: 'record_outcome', target: claim?.ref ?? null, note: 'link the lost response to the effect found in the ledger' }],
          blocked: ['retry the action (it would duplicate the effect)', 'tell the user it failed'],
          agent_message: 'That call timed out, but the effect did land. I have attached it to this request instead of retrying — nothing was charged twice.',
          rationale: 'The agent believed the call failed. The sources show the effect exists, so a retry would duplicate it.',
        };
      }
      return {
        ...base,
        decision: DECISION.SETTLE,
        title: 'Settled — the claim is supported',
        safe_to_retry: false,
        requires_human_approval: false,
        irreversible: false,
        actions: [{ type: 'seal_evidence', target: claim?.ref ?? null, note: 'append the evidence digest to the ledger' }],
        blocked: [],
        agent_message:
          result.corroborating_sources.length >= 2
            ? `Done and checked: ${joinLabels(result.corroborating_sources)} agree.`
            : 'Done.',
        rationale: `Confirmed by ${joinLabels(result.corroborating_sources)}.`,
      };

    case VERDICT.VERIFIED_DEGRADED:
      return {
        ...base,
        decision: DECISION.HAND_OFF,
        title: 'One source only — do not declare done yet',
        safe_to_retry: false,
        requires_human_approval: true,
        irreversible: false,
        actions: [{ type: 'request_second_source', target: claim?.ref ?? null, note: 'retry the unavailable source or attach an independent confirmation' }],
        blocked: ['report success to the user', 'retry the action'],
        agent_message: 'I can see it in one system but not in the others, so I am not calling it done yet. Checking again before I tell you it worked.',
        rationale: 'A single source matched. One source can be the same source twice: a replica, a cache, a stale view.',
      };

    case VERDICT.CONTRADICTED: {
      const declined = primaryReason?.reason === 'PAYMENT_DECLINED' || primaryReason?.code === 'PAYMENT_DECLINED';
      return {
        ...base,
        decision: DECISION.ESCALATE,
        title: declined ? 'The payment was declined, not accepted' : 'A source contradicts the claim',
        safe_to_retry: false,
        requires_human_approval: true,
        irreversible: false,
        actions: [
          { type: 'notify_user', target: claim?.ref ?? null, note: primaryReason?.message ?? 'contradiction found' },
          declined
            ? { type: 'request_alternative_payment', target: claim?.ref ?? null, note: 'the decline is a real answer, not a transport error' }
            : { type: 'request_human_review', target: claim?.ref ?? null, note: 'inspect the contradicting record before any further action' },
        ],
        blocked: ['retry the same request unchanged', 'report the effect as done'],
        agent_message: declined
          ? 'The payment did not go through — the provider declined it. Nothing was charged. Do you want to try another card?'
          : 'Something does not match what I was told to expect. I stopped instead of retrying, and flagged it for a person to look at.',
        rationale: 'A contradicting record is a real answer. Retrying the same request asks the same question and gets the same answer, or worse, duplicates a side effect.',
      };
    }

    case VERDICT.ABSENT:
      return {
        ...base,
        decision: DECISION.RETRY_SAFE,
        title: 'Nothing happened — safe to retry once',
        safe_to_retry: true,
        requires_human_approval: false,
        irreversible: false,
        actions: [{ type: 'retry_once', target: claim?.ref ?? null, note: `reuse idempotency key ${claim?.ref ?? 'n/a'}` }],
        blocked: ['report success to the user', 'retry with a new idempotency key'],
        agent_message:
          agentThought === 'reported_success'
            ? 'The system said it worked, but nothing was actually created. I have not told you it is done — retrying once with the same key now.'
            : 'It did not go through and nothing was left behind. Retrying once with the same key.',
        rationale: 'Both the primary and the money side show no effect, and both consistency points are past the write, so a retry cannot double anything.',
      };

    case VERDICT.PARTIAL: {
      const refund = moneyInvolved;
      return {
        ...base,
        decision: DECISION.COMPENSATE,
        title: 'Money moved, goods did not — compensate',
        safe_to_retry: false,
        requires_human_approval: true,
        irreversible: true,
        actions: [
          { type: 'notify_user', target: claim?.ref ?? null, note: primaryReason?.message ?? 'partial outcome' },
          refund
            ? { type: 'propose_refund', target: claim?.ref ?? null, note: 'a capture exists with no fulfillment — the customer holds the risk' }
            : { type: 'request_human_review', target: claim?.ref ?? null, note: 'complete or unwind the partial effect' },
        ],
        blocked: ['retry the whole flow (the capture would double)', 'report the order as complete'],
        agent_message: refund
          ? 'The payment went through but the order is not being fulfilled. I have not retried it. A refund is prepared and waiting for your approval.'
          : 'Only part of this completed. I stopped and prepared the cleanup for your approval.',
        rationale: 'A partial outcome is the expensive one: the customer paid and got nothing, and a retry adds a second charge to the first.',
      };
    }

    case VERDICT.DUPLICATED:
      return {
        ...base,
        decision: DECISION.COMPENSATE,
        title: 'Duplicate effect — refund the extra',
        safe_to_retry: false,
        requires_human_approval: true,
        irreversible: true,
        actions: [
          { type: 'propose_refund', target: primaryReason?.detail?.ids?.slice(1) ?? null, note: 'refund every capture after the first' },
          { type: 'notify_user', target: claim?.ref ?? null, note: 'the duplicate was created by a retry, not by the customer' },
        ],
        blocked: ['retry anything', 'report a single successful order'],
        agent_message: 'The customer was charged twice — the second charge came from a retry that should never have happened. A refund of the extra charge is ready for your approval.',
        rationale: 'The duplicate is already in the ledger. Only a compensating action unwinds it; more requests make it worse.',
      };

    default:
      return {
        ...base,
        decision: DECISION.HAND_OFF,
        title: 'Unknown — hand off, never retry blind',
        safe_to_retry: false,
        requires_human_approval: true,
        irreversible: false,
        actions: [
          { type: 'hold', target: claim?.ref ?? null, note: 'freeze this request until a source becomes readable' },
          { type: 'request_human_review', target: claim?.ref ?? null, note: 'a human or a second system must settle it' },
        ],
        blocked: ['retry the action', 'report success or failure to the user'],
        agent_message: 'I cannot confirm whether this went through — the systems I check did not answer. I am not retrying, because that could double it. Flagging it for a check.',
        rationale: 'Inconclusive is not permission. With no readable source, a retry is a coin flip with the customer’s money.',
      };
  }
}
