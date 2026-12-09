import * as logger from "firebase-functions/logger";
import {defineSecret} from "firebase-functions/params";
import {setGlobalOptions} from "firebase-functions";
import {onRequest} from "firebase-functions/v2/https";
import Stripe from "stripe";

setGlobalOptions({maxInstances: 10});

const stripeWebhookSecret = defineSecret("STRIPE_WEBHOOK_SECRET");

export const stripeWebhook = onRequest(
  {secrets: [stripeWebhookSecret]},
  (request, response) => {
    if (request.method !== "POST") {
      response.set("Allow", "POST").status(405).send("Method Not Allowed");
      return;
    }

    const signature = request.header("stripe-signature");
    if (!signature) {
      response.status(400).send("Missing Stripe signature");
      return;
    }

    let event: Stripe.Event;
    try {
      event = Stripe.webhooks.constructEvent(
        request.rawBody,
        signature,
        stripeWebhookSecret.value()
      );
    } catch {
      logger.warn("Rejected Stripe webhook with invalid signature");
      response.status(400).send("Invalid Stripe signature");
      return;
    }

    if (
      event.type === "customer.subscription.created" ||
      event.type === "customer.subscription.deleted" ||
      event.type === "customer.subscription.updated"
    ) {
      const subscription = event.data.object as Stripe.Subscription;
      const details = {
        eventId: event.id,
        eventType: event.type,
        subscriptionId: subscription.id,
        customerId: typeof subscription.customer === "string" ?
          subscription.customer :
          subscription.customer.id,
        status: subscription.status,
        cancelAtPeriodEnd: subscription.cancel_at_period_end,
      };

      if (event.type === "customer.subscription.created") {
        logger.info("Stripe subscription created", details);
      } else if (event.type === "customer.subscription.deleted") {
        logger.info("Stripe subscription cancelled", {
          ...details,
          canceledAt: subscription.canceled_at,
        });
      } else {
        const previousAttributes = event.data.previous_attributes as
          | Partial<Stripe.Subscription>
          | undefined;
        if (
          previousAttributes?.cancel_at_period_end !==
          subscription.cancel_at_period_end
        ) {
          logger.info(
            subscription.cancel_at_period_end ?
              "Stripe subscription cancellation scheduled" :
              "Stripe subscription cancellation revoked",
            details
          );
        }
      }
    }

    response.status(200).json({received: true});
  }
);
