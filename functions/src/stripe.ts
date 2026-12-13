import {initializeApp} from "firebase-admin/app";
import {
  DocumentReference,
  FieldValue,
  getFirestore,
  Timestamp,
} from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";
import {defineSecret} from "firebase-functions/params";
import {
  type Request,
  type Response,
} from "firebase-functions/v2/https";
import Stripe from "stripe";

initializeApp();

const firestore = getFirestore();

export const stripeWebhookSecret = defineSecret("STRIPE_WEBHOOK_SECRET");
export const stripeSecretKey = defineSecret("STRIPE_SECRET_KEY");

type WebhookEvent = {
  id: string;
  type: string;
  created: number;
  data: {
    object: unknown;
    previous_attributes?: unknown;
  };
};

const thinEventTypes: Record<string, string> = {
  "v1.checkout.session.completed": "checkout.session.completed",
  "v1.checkout.session.async_payment_succeeded":
    "checkout.session.async_payment_succeeded",
  "v1.customer.subscription.created": "customer.subscription.created",
  "v1.customer.subscription.deleted": "customer.subscription.deleted",
  "v1.customer.subscription.updated": "customer.subscription.updated",
};

async function parseWebhookEvent(
  rawBody: Buffer,
  signature: string
): Promise<WebhookEvent | null> {
  const webhookSecret = stripeWebhookSecret.value();
  try {
    return Stripe.webhooks.constructEvent(rawBody, signature, webhookSecret);
  } catch {
    const stripe = new Stripe(stripeSecretKey.value());
    const notification = stripe.parseEventNotification(
      rawBody,
      signature,
      webhookSecret
    );
    const eventType = thinEventTypes[notification.type];
    if (!eventType) {
      return null;
    }

    let object: unknown;
    switch (notification.type) {
      case "v1.checkout.session.completed":
      case "v1.checkout.session.async_payment_succeeded":
      case "v1.customer.subscription.created":
      case "v1.customer.subscription.deleted":
      case "v1.customer.subscription.updated":
        object = await notification.fetchRelatedObject();
        break;
      default:
        return null;
    }

    const created = Date.parse(notification.created);
    if (Number.isNaN(created)) {
      throw new Error("Stripe thin event has an invalid creation timestamp");
    }

    return {
      id: notification.id,
      type: eventType,
      created: Math.floor(created / 1000),
      data: {
        object,
      },
    };
  }
}

async function findUsersForSubscription(
  subscription: Stripe.Subscription
): Promise<DocumentReference[]> {
  const users = firestore.collection("users");
  const linkedUsers = await users
    .where("stripeSubscriptionId", "==", subscription.id)
    .get();
  if (!linkedUsers.empty) {
    return linkedUsers.docs.map((user) => user.ref);
  }

  const stripe = new Stripe(stripeSecretKey.value());
  const sessions = await stripe.checkout.sessions.list({
    subscription: subscription.id,
    limit: 1,
  });
  const session = sessions.data[0];
  if (!session) {
    return [];
  }

  const usersWithSessionToken = await users
    .where("subscriptionToken", "==", session.id)
    .get();
  if (!usersWithSessionToken.empty) {
    return usersWithSessionToken.docs.map((user) => user.ref);
  }

  const userId = session.client_reference_id;
  if (!userId || userId.includes("/")) {
    return [];
  }

  const userRef = users.doc(userId);
  const user = await userRef.get();
  if (!user.exists) {
    return [];
  }

  const currentToken = user.get("subscriptionToken");
  if (!currentToken || currentToken === session.id) {
    return [userRef];
  }
  return [];
}

async function updateUserSubscriptionFromEvent(
  event: WebhookEvent,
  subscription: Stripe.Subscription
): Promise<boolean> {
  const userRefs = await findUsersForSubscription(subscription);
  if (userRefs.length === 0) {
    logger.error("No Firebase user found for Stripe subscription", {
      eventId: event.id,
      subscriptionId: subscription.id,
    });
    return false;
  }

  const fields: Record<string, string | boolean | Timestamp | FieldValue> = {
    stripeSubscriptionId: subscription.id,
    subscriptionStatus: subscription.status,
    cancelAtPeriodEnd: subscription.cancel_at_period_end,
  };
  const periodEnds = subscription.items.data.map((item) => item.current_period_end);
  const currentPeriodEnd = periodEnds.length > 0 ? Math.max(...periodEnds) : undefined;
  if (currentPeriodEnd !== undefined) {
    fields.currentPeriodEnd = Timestamp.fromMillis(currentPeriodEnd * 1000);
  }
  const customerId = typeof subscription.customer === "string" ?
    subscription.customer :
    subscription.customer.id;
  fields.stripeCustomerId = customerId;

  if (event.type === "customer.subscription.deleted") {
    const endedAt = subscription.ended_at ??
      subscription.canceled_at ??
      event.created;
    fields.dateOfEndingSubscription = Timestamp.fromMillis(endedAt * 1000);
    fields.cancellationRequestedAt = Timestamp.fromMillis(
      (subscription.canceled_at ?? event.created) * 1000
    );
    fields.subscriptionToken = FieldValue.delete();
  } else {
    const scheduledEnd = subscription.cancel_at ??
      (subscription.cancel_at_period_end ? currentPeriodEnd ?? null : null);
    if (scheduledEnd !== null) {
      fields.dateOfEndingSubscription = Timestamp.fromMillis(scheduledEnd * 1000);
      fields.cancellationRequestedAt = Timestamp.fromMillis(event.created * 1000);
    } else {
      fields.dateOfEndingSubscription = FieldValue.delete();
      fields.cancellationRequestedAt = FieldValue.delete();
    }
  }

  const cancellationReason = subscription.cancellation_details?.reason;
  fields.cancellationReason = cancellationReason ?? FieldValue.delete();

  await Promise.all(userRefs.map((userRef) => userRef.update(fields)));
  logger.info("Firebase user subscription updated from Stripe", {
    eventId: event.id,
    eventType: event.type,
    subscriptionId: subscription.id,
    userCount: userRefs.length,
    status: subscription.status,
    dateOfEndingSubscription: fields.dateOfEndingSubscription,
  });
  return true;
}

function getSubscriptionDetails(
  event: WebhookEvent,
  subscription: Stripe.Subscription
) {
  return {
    eventId: event.id,
    eventType: event.type,
    subscriptionId: subscription.id,
    customerId: typeof subscription.customer === "string" ?
      subscription.customer :
      subscription.customer.id,
    status: subscription.status,
    cancelAtPeriodEnd: subscription.cancel_at_period_end,
  };
}

async function handleSubscriptionCreated(
  event: WebhookEvent,
  subscription: Stripe.Subscription
): Promise<boolean> {
  const userUpdated = await updateUserSubscriptionFromEvent(event, subscription);
  if (!userUpdated) {
    return false;
  }

  logger.info("Stripe subscription created", getSubscriptionDetails(event, subscription));
  return true;
}

async function handleSubscriptionCancelled(
  event: WebhookEvent,
  subscription: Stripe.Subscription
): Promise<boolean> {
  const userUpdated = await updateUserSubscriptionFromEvent(event, subscription);
  if (!userUpdated) {
    return false;
  }

  logger.info("Stripe subscription cancelled", {
    ...getSubscriptionDetails(event, subscription),
    canceledAt: subscription.canceled_at,
  });
  return true;
}

async function handleSubscriptionResubscribed(
  event: WebhookEvent,
  subscription: Stripe.Subscription
): Promise<boolean> {
  const userUpdated = await updateUserSubscriptionFromEvent(event, subscription);
  if (!userUpdated) {
    return false;
  }

  logger.info("Stripe subscription resubscribed", getSubscriptionDetails(event, subscription));
  return true;
}

async function isSubscriptionResubscribed(
  event: WebhookEvent,
  subscription: Stripe.Subscription
): Promise<boolean> {
  const previousAttributes = event.data.previous_attributes as
    | Partial<Stripe.Subscription>
    | undefined;
  const isActive = subscription.status === "active" ||
    subscription.status === "trialing";

  if (
    previousAttributes?.status === "canceled" &&
    isActive
  ) {
    return true;
  }

  if (
    previousAttributes?.cancel_at_period_end === true &&
    subscription.cancel_at_period_end === false
  ) {
    return true;
  }

  if (
    previousAttributes?.cancel_at !== undefined &&
    previousAttributes.cancel_at !== null &&
    subscription.cancel_at === null
  ) {
    return true;
  }

  const userRefs = await findUsersForSubscription(subscription);
  if (userRefs.length === 0) {
    return false;
  }

  const userSnapshots = await Promise.all(userRefs.map((userRef) => userRef.get()));
  return userSnapshots.some((user) => {
    const statusWasCanceled = user.get("subscriptionStatus") === "canceled" &&
      isActive;
    const cancellationWasRevoked = user.get("cancelAtPeriodEnd") === true &&
      subscription.cancel_at_period_end === false;
    return statusWasCanceled || cancellationWasRevoked;
  });
}

async function handleSubscriptionUpdated(
  event: WebhookEvent,
  subscription: Stripe.Subscription
): Promise<boolean> {
  if (await isSubscriptionResubscribed(event, subscription)) {
    return handleSubscriptionResubscribed(event, subscription);
  }

  const userUpdated = await updateUserSubscriptionFromEvent(event, subscription);
  if (!userUpdated) {
    return false;
  }

  const previousAttributes = event.data.previous_attributes as
    | Partial<Stripe.Subscription>
    | undefined;
  const cancellationScheduleChanged =
    previousAttributes?.cancel_at_period_end !== undefined &&
    previousAttributes.cancel_at_period_end !== subscription.cancel_at_period_end ||
    previousAttributes?.cancel_at !== undefined &&
    previousAttributes.cancel_at !== subscription.cancel_at;
  if (cancellationScheduleChanged) {
    logger.info(
      subscription.cancel_at_period_end || subscription.cancel_at !== null ?
        "Stripe subscription cancellation scheduled" :
        "Stripe subscription cancellation revoked",
      getSubscriptionDetails(event, subscription)
    );
  }
  return true;
}

export async function handleStripeWebhook(
  request: Request,
  response: Response
): Promise<void> {
  if (request.method !== "POST") {
    response.set("Allow", "POST").status(405).send("Method Not Allowed");
    return;
  }

  const signature = request.header("stripe-signature");
  if (!signature) {
    response.status(400).send("Missing Stripe signature");
    return;
  }

  let event: WebhookEvent | null;
  try {
    event = await parseWebhookEvent(request.rawBody, signature);
  } catch (error) {
    if (error instanceof Stripe.errors.StripeSignatureVerificationError) {
      logger.warn("Rejected Stripe webhook with invalid signature");
      response.status(400).send("Invalid Stripe signature");
      return;
    }

    logger.error("Failed to parse or retrieve Stripe webhook event", {
      error: error instanceof Error ? error.message : String(error),
    });
    response.status(500).send("Failed to process Stripe webhook");
    return;
  }

  if (!event) {
    response.status(200).json({received: true});
    return;
  }

  if (
    event.type === "checkout.session.completed" ||
    event.type === "checkout.session.async_payment_succeeded"
  ) {
    const session = event.data.object as Stripe.Checkout.Session;
    if (session.mode === "subscription" && session.payment_status !== "unpaid") {
      const userId = session.client_reference_id;
      const subscriptionId = typeof session.subscription === "string" ?
        session.subscription :
        session.subscription?.id;

      if (!userId || userId.includes("/") || !subscriptionId) {
        logger.warn("Stripe checkout session is missing a valid user or subscription", {
          eventId: event.id,
          sessionId: session.id,
        });
        response.status(200).json({received: true});
        return;
      }

      const fields: Record<string, string | Timestamp> = {
        dateOfSubscription: Timestamp.fromMillis(event.created * 1000),
        subscriptionToken: session.id,
        stripeSubscriptionId: subscriptionId,
      };
      const customerId = typeof session.customer === "string" ?
        session.customer :
        session.customer?.id;
      if (customerId) {
        fields.stripeCustomerId = customerId;
      }

      await firestore.collection("users").doc(userId).update(fields);
      logger.info("Stripe subscription saved to Firebase user", {
        eventId: event.id,
        userId,
        sessionId: session.id,
        subscriptionId,
      });
    } else if (
      session.mode === "subscription" &&
      session.payment_status === "unpaid"
    ) {
      logger.info("Stripe subscription checkout is awaiting payment", {
        eventId: event.id,
        sessionId: session.id,
      });
    }
  }

  if (
    event.type === "customer.subscription.created" ||
    event.type === "customer.subscription.deleted" ||
    event.type === "customer.subscription.updated"
  ) {
    const subscription = event.data.object as Stripe.Subscription;
    let userUpdated: boolean;
    if (event.type === "customer.subscription.created") {
      userUpdated = await handleSubscriptionCreated(event, subscription);
    } else if (event.type === "customer.subscription.deleted") {
      userUpdated = await handleSubscriptionCancelled(event, subscription);
    } else {
      userUpdated = await handleSubscriptionUpdated(event, subscription);
    }

    if (!userUpdated) {
      response.status(500).send("Subscription is not linked to a Firebase user");
      return;
    }
  }

  response.status(200).json({received: true});
}
