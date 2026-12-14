<?php
/**
 * Plugin Name:       Minuto Subscription Frequency
 * Description:       Lets coffee-subscription customers choose delivery every 1, 2 or 3 months, gives renewal orders the shipping method of the first order so they can be sent to Cargo, and links guest subscription orders to a customer account so the subscription can be created. Works alongside the theme's subscription builder without changing it.
 * Version:           0.3.0
 * Author:            Minuto Cafe
 * Requires at least: 6.0
 * Requires PHP:      7.4
 *
 * How it fits the theme (app/Providers/CoffeeSubscriptionServiceProvider.php):
 *   1. The subscription page sends its form to admin-ajax action
 *      create_coffee_subscription. Our script adds `minuto_sub_interval` to that
 *      request; we read it at priority 5, before the theme's handler (10), and
 *      keep it in the WooCommerce session next to the theme's own data.
 *   2. At checkout the value is written onto the order, so it survives even if
 *      the session is gone by the time payment completes.
 *   3. The theme creates the subscription with wcs_create_subscription(),
 *      hardcoded to monthly. WooCommerce Subscriptions passes every new
 *      subscription through the `wcs_created_subscription` filter before the
 *      theme activates it; we change the interval there. On activation and
 *      after every renewal, WCS calculates the next charge from that interval.
 *
 *   4. The theme copies products, discount and addresses onto the subscription
 *      but no shipping line, so every renewal order arrives without a shipping
 *      method, and Cargo (which only offers "שלח ל CARGO" for allowed methods)
 *      ignores it. When WCS creates a renewal order for a coffee subscription
 *      with no shipping line, we copy the first order's shipping method onto
 *      it at 0 ₪, so the amount charged is unchanged. This also covers
 *      subscriptions created before this version.
 *
 *   5. WooCommerce Subscriptions refuses to create a subscription for an order
 *      with no customer account, so a guest who pays for a coffee subscription
 *      got a paid order and no subscription. At checkout, before the theme
 *      creates the subscription, we attach a guest coffee-subscription order to
 *      the account with the billing email, or create that account. A new
 *      customer gets WooCommerce's own "your account was created" email with a
 *      link to set a password; an existing customer gets an order note email
 *      after payment saying the subscription is in their account.
 *
 * Fail-safe: any missing or unexpected value leaves the subscription exactly as
 * the theme makes it today (monthly). Deactivating the plugin restores today's
 * behaviour for new sign-ups; subscriptions already created keep their schedule.
 */

if (!defined('ABSPATH')) {
    exit;
}

final class Minuto_Subscription_Frequency
{
    const VERSION     = '0.3.0';
    const ALLOWED     = [1, 2, 3];
    const SESSION_KEY = 'minuto_sub_interval';
    const META_KEY    = '_minuto_sub_interval';

    public static function init(): void
    {
        // 1. Capture the choice from the theme's own AJAX request.
        add_action('wp_ajax_create_coffee_subscription', [__CLASS__, 'capture_interval'], 5);
        add_action('wp_ajax_nopriv_create_coffee_subscription', [__CLASS__, 'capture_interval'], 5);

        // 2. Copy it onto the order at checkout.
        add_action('woocommerce_checkout_create_order', [__CLASS__, 'save_interval_on_order'], 10, 1);

        // 3. Apply it when the subscription is created.
        add_filter('wcs_created_subscription', [__CLASS__, 'apply_interval'], 10, 1);

        // 4. Give renewal orders a shipping method so they can go to Cargo.
        add_filter('wcs_renewal_order_created', [__CLASS__, 'add_shipping_to_renewal'], 20, 2);

        // 5. Guests: link the order to an account before the theme (priority 20) needs one.
        add_action('woocommerce_checkout_order_processed', [__CLASS__, 'link_guest_order'], 5, 1);
        add_action('woocommerce_order_status_processing', [__CLASS__, 'notify_linked_customer'], 30, 1);
        add_action('woocommerce_order_status_completed', [__CLASS__, 'notify_linked_customer'], 30, 1);

        add_action('wp_enqueue_scripts', [__CLASS__, 'enqueue']);
    }

    /** An allowed interval, or 1 for anything else. */
    public static function sanitize_interval($value): int
    {
        $n = is_numeric($value) ? (int) $value : 1;
        return in_array($n, self::ALLOWED, true) ? $n : 1;
    }

    /** Runs before the theme's handler; never sends a response. */
    public static function capture_interval(): void
    {
        if (!wp_verify_nonce($_POST['security'] ?? '', 'coffee_subscription_nonce')) {
            return; // the theme's handler rejects the request itself
        }
        if (!function_exists('WC') || !WC() || !WC()->session) {
            return;
        }
        $interval = self::sanitize_interval(wp_unslash($_POST['minuto_sub_interval'] ?? 1));
        WC()->session->set(self::SESSION_KEY, $interval);
    }

    /** @param WC_Order $order */
    public static function save_interval_on_order($order): void
    {
        if (!function_exists('WC') || !WC() || !WC()->session) {
            return;
        }
        if (!WC()->session->get('coffee_subscription_intent')) {
            return; // not a coffee-subscription checkout
        }
        $interval = self::sanitize_interval(WC()->session->get(self::SESSION_KEY));
        if ($interval > 1) {
            $order->update_meta_data(self::META_KEY, $interval);
        }
    }

    /**
     * @param WC_Subscription $subscription
     * @return WC_Subscription the same object, so the theme keeps working on it
     */
    public static function apply_interval($subscription)
    {
        try {
            if (!is_object($subscription) || !method_exists($subscription, 'get_parent_id')) {
                return $subscription;
            }
            // Only touch what the theme creates: monthly, every 1.
            if ($subscription->get_billing_period() !== 'month' || (int) $subscription->get_billing_interval() !== 1) {
                return $subscription;
            }
            $order = wc_get_order($subscription->get_parent_id());
            if (!$order) {
                return $subscription;
            }
            $interval = self::sanitize_interval($order->get_meta(self::META_KEY));
            if ($interval === 1) {
                return $subscription;
            }

            $subscription->set_billing_interval($interval);
            $subscription->update_meta_data(self::META_KEY, $interval);
            $subscription->save();
            $subscription->add_order_note(sprintf('תדירות משלוח: %s (נקבע על ידי הלקוח בדף המנוי)', self::label($interval)));

            if (function_exists('WC') && WC() && WC()->session) {
                WC()->session->__unset(self::SESSION_KEY);
            }
        } catch (Throwable $e) {
            // Leave the subscription monthly rather than break the theme's flow.
            if (function_exists('wc_get_logger')) {
                wc_get_logger()->error('Interval not applied: ' . $e->getMessage(), ['source' => 'minuto-subscription-frequency']);
            }
        }
        return $subscription;
    }

    /**
     * Copies the first order's shipping method onto a coffee-subscription
     * renewal order that has none. The copied line costs 0, so the order total
     * (the amount the gateway charges) does not change.
     *
     * @param WC_Order        $renewal_order
     * @param WC_Subscription $subscription
     * @return WC_Order the same order
     */
    public static function add_shipping_to_renewal($renewal_order, $subscription)
    {
        try {
            if (!($renewal_order instanceof WC_Order) || !is_object($subscription) || !method_exists($subscription, 'get_parent')) {
                return $renewal_order;
            }
            if ($subscription->get_meta('_coffee_subscription_created') !== 'yes') {
                return $renewal_order; // not from the coffee builder
            }
            if (count($renewal_order->get_shipping_methods()) > 0) {
                return $renewal_order; // already has one
            }
            $parent = $subscription->get_parent();
            if (!$parent) {
                return $renewal_order;
            }

            $names = [];
            foreach ($parent->get_shipping_methods() as $source) {
                $item = new WC_Order_Item_Shipping();
                $item->set_method_title($source->get_method_title());
                $item->set_method_id($source->get_method_id());
                $item->set_instance_id($source->get_instance_id());
                $item->set_total(0);
                $item->set_taxes(['total' => []]);
                $renewal_order->add_item($item);
                $names[] = $source->get_method_title();
            }
            if (!$names) {
                return $renewal_order;
            }
            $renewal_order->save();
            $renewal_order->add_order_note('שיטת משלוח הועתקה מההזמנה הראשונה של המנוי: ' . implode(', ', $names));
        } catch (Throwable $e) {
            if (function_exists('wc_get_logger')) {
                wc_get_logger()->error('Shipping not added to renewal: ' . $e->getMessage(), ['source' => 'minuto-subscription-frequency']);
            }
        }
        return $renewal_order;
    }

    const LINKED_META   = '_minuto_linked_account';   // 'existing' | 'new'
    const NOTIFIED_META = '_minuto_linked_account_notified';

    /** True if the order holds a coffee-subscription item (the theme's own marker). */
    private static function is_coffee_subscription_order($order): bool
    {
        foreach ($order->get_items() as $item) {
            if ($item->get_meta('מנוי')) {
                return true;
            }
        }
        return false;
    }

    /**
     * Gives a guest coffee-subscription order a customer, so the theme's
     * wcs_create_subscription() call succeeds. Runs during checkout, where the
     * session still holds the subscription's discount.
     *
     * @param int $order_id
     */
    public static function link_guest_order($order_id): void
    {
        try {
            $order = wc_get_order($order_id);
            if (!$order || $order->get_customer_id() > 0 || $order->get_meta('_coffee_subscription_created') === 'yes') {
                return;
            }
            if (!self::is_coffee_subscription_order($order)) {
                return;
            }
            $email = sanitize_email($order->get_billing_email());
            if (!$email || !is_email($email)) {
                return;
            }

            $user = get_user_by('email', $email);
            if ($user) {
                $user_id = (int) $user->ID;
                $kind = 'existing';
            } else {
                // Empty password: WooCommerce generates one (site setting) and its
                // "account created" email gives the customer a set-password link.
                $user_id = wc_create_new_customer($email, '', '', [
                    'first_name' => $order->get_billing_first_name(),
                    'last_name'  => $order->get_billing_last_name(),
                ]);
                if (is_wp_error($user_id)) {
                    throw new Exception($user_id->get_error_message());
                }
                $user_id = (int) $user_id;
                $kind = 'new';

                $customer = new WC_Customer($user_id);
                foreach (['first_name', 'last_name', 'company', 'address_1', 'address_2', 'city', 'state', 'postcode', 'country', 'phone'] as $f) {
                    $get = "get_billing_$f";
                    $set = "set_billing_$f";
                    $customer->$set($order->$get());
                    if ($f !== 'phone') {
                        $sget = "get_shipping_$f";
                        $sset = "set_shipping_$f";
                        $customer->$sset($order->$sget());
                    }
                }
                $customer->set_billing_email($email);
                $customer->save();
            }

            $order->set_customer_id($user_id);
            $order->update_meta_data(self::LINKED_META, $kind);
            $order->save();
            $order->add_order_note($kind === 'new'
                ? sprintf('הזמנת אורח למנוי: נוצר חשבון לקוח חדש (#%d) כדי שהמנוי ייווצר. ללקוח נשלח מייל ליצירת סיסמה.', $user_id)
                : sprintf('הזמנת אורח למנוי: שויכה לחשבון הלקוח הקיים עם אותו אימייל (#%d) כדי שהמנוי ייווצר.', $user_id));
        } catch (Throwable $e) {
            if (function_exists('wc_get_logger')) {
                wc_get_logger()->error('Guest order not linked: ' . $e->getMessage(), ['source' => 'minuto-subscription-frequency', 'order_id' => $order_id]);
            }
        }
    }

    /**
     * After payment, tells a customer whose guest order was put on their
     * existing account where to find the subscription. New accounts already got
     * WooCommerce's account email. Sent once.
     *
     * @param int $order_id
     */
    public static function notify_linked_customer($order_id): void
    {
        try {
            $order = wc_get_order($order_id);
            if (!$order || $order->get_meta(self::LINKED_META) !== 'existing' || $order->get_meta(self::NOTIFIED_META)) {
                return;
            }
            $order->update_meta_data(self::NOTIFIED_META, gmdate('c'));
            $order->save();
            $order->add_order_note(
                'המנוי שלך נשמר בחשבון הקיים שלך באתר, לפי כתובת האימייל שהזנת. '
                . 'אפשר לראות ולנהל אותו בכל עת באזור "החשבון שלי": ' . wc_get_page_permalink('myaccount'),
                1 // customer note: WooCommerce emails it to the customer
            );
        } catch (Throwable $e) {
            if (function_exists('wc_get_logger')) {
                wc_get_logger()->error('Linked-account note not sent: ' . $e->getMessage(), ['source' => 'minuto-subscription-frequency', 'order_id' => $order_id]);
            }
        }
    }

    public static function label(int $interval): string
    {
        switch ($interval) {
            case 2:
                return 'כל חודשיים';
            case 3:
                return 'כל 3 חודשים';
            default:
                return 'כל חודש';
        }
    }

    public static function enqueue(): void
    {
        $base = plugin_dir_url(__FILE__) . 'assets/';
        $labels = [];
        foreach (self::ALLOWED as $n) {
            $labels[$n] = self::label($n);
        }

        if (is_page_template('page-coffee-subscription.blade.php') || is_page('coffee-subscription')) {
            wp_enqueue_script('minuto-sub-frequency-page', $base . 'subscription-page.js', [], self::VERSION, true);
            wp_localize_script('minuto-sub-frequency-page', 'minutoSubFrequency', [
                'allowed' => self::ALLOWED,
                'labels'  => $labels,
            ]);
            return;
        }

        if (function_exists('is_checkout') && is_checkout() && function_exists('WC') && WC() && WC()->session
            && WC()->session->get('coffee_subscription_intent')) {
            $interval = self::sanitize_interval(WC()->session->get(self::SESSION_KEY));
            if ($interval > 1) {
                wp_enqueue_script('minuto-sub-frequency-checkout', $base . 'checkout.js', [], self::VERSION, true);
                wp_localize_script('minuto-sub-frequency-checkout', 'minutoSubFrequency', [
                    'interval' => $interval,
                    'label'    => self::label($interval),
                    'next'     => $interval === 2 ? 'בעוד חודשיים' : 'בעוד ' . $interval . ' חודשים',
                ]);
            }
        }
    }
}

Minuto_Subscription_Frequency::init();
