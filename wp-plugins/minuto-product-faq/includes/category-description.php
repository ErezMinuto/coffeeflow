<?php
/**
 * Minuto Product FAQ — v0.8.0: category text below the products.
 *
 * The theme (Radicle) prints a product category's description above the
 * products grid. A long text (the "פולי קפה" category had 246 words on
 * 2026-12-04) pushes the products below the fold, a full screen on a phone.
 * This keeps a short intro above the products and moves the rest under the
 * grid. Google still reads every word: the rest stays in the page's HTML.
 *
 * Split: the intro is everything before the first <h2>; with no <h2>, the
 * first paragraph. A text that is only an intro is left as it is.
 *
 * How (same pattern as minuto-category-pagination, since the theme does not
 * fire WooCommerce's loop hooks):
 *   - woocommerce_taxonomy_archive_description_raw → only the intro is printed
 *     in the header;
 *   - wp_footer → the rest is printed, and a small script moves it right after
 *     the products grid (after the page links, when that plugin shows them).
 *     Without JavaScript it stays at the bottom of the page, still in the HTML.
 *
 * Safety: Settings → Minuto category text. Mode "test" (the default) changes
 * only the categories listed there (default 379, פולי קפה); "on" changes every
 * product category; "off" or deactivating the plugin restores the old layout.
 * Nothing is written to categories. After changing it, clear WP Rocket's cache.
 */

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

const MINUTO_CATDESC_OPT_MODE  = 'minuto_catdesc_mode';   // off | test | on
const MINUTO_CATDESC_OPT_TERMS = 'minuto_catdesc_terms';  // comma-separated product_cat ids for test mode

/** Visible words of an HTML fragment. */
function minuto_catdesc_words( $html ) {
	$text = trim( preg_replace( '/\s+/u', ' ', html_entity_decode( strip_tags( (string) $html ), ENT_QUOTES, 'UTF-8' ) ) );
	return '' === $text ? 0 : count( preg_split( '/\s+/u', $text ) );
}

/**
 * Splits a category description into [ intro, rest ].
 * rest is '' when there is nothing worth moving (then nothing changes).
 */
function minuto_catdesc_split( $html ) {
	$html = trim( (string) $html );
	if ( '' === $html ) {
		return array( '', '' );
	}
	$intro = '';
	$rest  = '';
	$h2    = stripos( $html, '<h2' );
	if ( false !== $h2 && minuto_catdesc_words( substr( $html, 0, $h2 ) ) > 0 ) {
		$intro = substr( $html, 0, $h2 );
		$rest  = substr( $html, $h2 );
	} else {
		$end = stripos( $html, '</p>' );
		if ( false !== $end ) {
			$intro = substr( $html, 0, $end + 4 );
			$rest  = substr( $html, $end + 4 );
		}
	}
	$intro = trim( $intro );
	$rest  = trim( $rest );
	if ( '' === $intro || 0 === minuto_catdesc_words( $rest ) ) {
		return array( $html, '' );
	}
	return array( $intro, $rest );
}

/** Whether the change applies to this category under the given settings. */
function minuto_catdesc_enabled( $mode, $test_terms, $term_id ) {
	if ( 'on' === $mode ) {
		return true;
	}
	return 'test' === $mode && in_array( (int) $term_id, array_map( 'intval', (array) $test_terms ), true );
}

function minuto_catdesc_mode() {
	$m = get_option( MINUTO_CATDESC_OPT_MODE, 'test' );
	return in_array( $m, array( 'off', 'test', 'on' ), true ) ? $m : 'off';
}

function minuto_catdesc_terms() {
	$raw = (string) get_option( MINUTO_CATDESC_OPT_TERMS, '379' );
	return array_values( array_filter( array_map( 'intval', preg_split( '/[\s,]+/', $raw ) ) ) );
}

/** The part moved under the grid on this request, set by the filter below. */
$GLOBALS['minuto_catdesc_rest'] = '';

add_filter(
	'woocommerce_taxonomy_archive_description_raw',
	function ( $description, $term ) {
		if ( ! $term || ! isset( $term->taxonomy, $term->term_id ) || 'product_cat' !== $term->taxonomy ) {
			return $description;
		}
		if ( ! minuto_catdesc_enabled( minuto_catdesc_mode(), minuto_catdesc_terms(), $term->term_id ) ) {
			return $description;
		}
		list( $intro, $rest ) = minuto_catdesc_split( $description );
		if ( '' === $rest ) {
			return $description;
		}
		$GLOBALS['minuto_catdesc_rest'] = $rest;
		return $intro;
	},
	10,
	2
);

// Priority 6: after minuto-category-pagination (5) has moved its page links
// under the grid, so the text lands below them.
add_action(
	'wp_footer',
	function () {
		$rest = (string) $GLOBALS['minuto_catdesc_rest'];
		if ( '' === $rest ) {
			return;
		}
		$body = function_exists( 'wc_format_content' ) ? wc_format_content( wp_kses_post( $rest ) ) : wpautop( wp_kses_post( $rest ) );
		echo '<style>.minuto-catdesc-more{max-width:72rem;margin:2rem auto;padding:0 1rem;box-sizing:border-box}.minuto-catdesc-more h2{font-size:1.25rem;margin:1.25rem 0 .5rem}</style>';
		echo '<div class="term-description minuto-catdesc-more" id="minuto-catdesc-more">' . $body . '</div>'; // phpcs:ignore WordPress.Security.EscapeOutput -- wp_kses_post above
		echo '<script>(function(){var el=document.getElementById("minuto-catdesc-more");if(!el)return;var grid=null,els=document.querySelectorAll("[wire\\\\:snapshot]");for(var i=0;i<els.length;i++){var s=els[i].getAttribute("wire:snapshot")||"";if(s.indexOf("\\"name\\":\\"products-grid\\"")!==-1){grid=els[i];break;}}if(!grid)return;var nav=document.querySelector(".mcp-pagination");var anchor=(nav&&grid.nextElementSibling===nav)?nav:grid;anchor.insertAdjacentElement("afterend",el);})();</script>';
	},
	6
);

// ── Settings → Minuto category text ─────────────────────────────────────────
add_action(
	'admin_init',
	function () {
		register_setting( 'minuto_catdesc', MINUTO_CATDESC_OPT_MODE, array( 'type' => 'string', 'default' => 'test', 'sanitize_callback' => function ( $v ) { return in_array( $v, array( 'off', 'test', 'on' ), true ) ? $v : 'off'; } ) );
		register_setting( 'minuto_catdesc', MINUTO_CATDESC_OPT_TERMS, array( 'type' => 'string', 'default' => '379', 'sanitize_callback' => function ( $v ) { return implode( ',', array_filter( array_map( 'intval', preg_split( '/[\s,]+/', (string) $v ) ) ) ); } ) );
	}
);

add_action(
	'admin_menu',
	function () {
		add_options_page(
			'Minuto category text',
			'Minuto category text',
			'manage_options',
			'minuto-category-text',
			function () {
				$mode = minuto_catdesc_mode();
				?>
				<div class="wrap">
					<h1>Minuto category text</h1>
					<p>Keeps a short intro above the products and moves the rest of a category's text under the products grid. Nothing is written to categories. After a change, clear the WP Rocket cache.</p>
					<form method="post" action="options.php">
						<?php settings_fields( 'minuto_catdesc' ); ?>
						<table class="form-table">
							<tr><th scope="row">Mode</th><td>
								<?php foreach ( array( 'off' => 'Off (text above the products, as before)', 'test' => 'Test (only the categories below)', 'on' => 'On (every product category)' ) as $v => $label ) : ?>
									<label style="display:block"><input type="radio" name="<?php echo esc_attr( MINUTO_CATDESC_OPT_MODE ); ?>" value="<?php echo esc_attr( $v ); ?>" <?php checked( $mode, $v ); ?>> <?php echo esc_html( $label ); ?></label>
								<?php endforeach; ?>
							</td></tr>
							<tr><th scope="row"><label for="minuto-catdesc-terms">Test categories (ids)</label></th><td>
								<input id="minuto-catdesc-terms" type="text" class="regular-text" name="<?php echo esc_attr( MINUTO_CATDESC_OPT_TERMS ); ?>" value="<?php echo esc_attr( implode( ',', minuto_catdesc_terms() ) ); ?>">
								<p class="description">Comma-separated product category ids. 379 = פולי קפה.</p>
							</td></tr>
						</table>
						<?php submit_button(); ?>
					</form>
				</div>
				<?php
			}
		);
	}
);
