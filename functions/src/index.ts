import {setGlobalOptions} from "firebase-functions";
import {onRequest} from "firebase-functions/v2/https";
import {
  handleStripeWebhook,
  stripeSecretKey,
  stripeWebhookSecret,
} from "./stripe";

setGlobalOptions({maxInstances: 10});

export const stripeWebhook = onRequest(
  {secrets: [stripeWebhookSecret, stripeSecretKey]},
  handleStripeWebhook
);
