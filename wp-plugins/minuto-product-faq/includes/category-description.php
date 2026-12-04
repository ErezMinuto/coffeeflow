<?php
/**
 * Minuto Product FAQ — v0.8.2: category text below the products.
 *
 * The theme (Radicle) prints a product category's description above the
 * products grid. A long text (the "פולי קפה" category had 246 words on
 * 2026-12-04) pushes the products below the fold, a full screen on a phone.
 * This keeps a short intro above the products and moves the rest under the
 * grid. Google still reads every word: the rest stays in the page's HTML.
 *
 * Split: the intro is everything before the first <h2>; with no <h2>, the
 * first paragraph: up to the first </p>, or, in a description stored as plain
 * text (as on this site: WordPress adds the <p> tags only when it prints it),
 * up to the first blank line. A text that is only an intro is left as it is.
 *
 * How:
 *   - The theme prints the description itself: v0.8.0 relied on WooCommerce's
 *     woocommerce_taxonomy_archive_description_raw filter, which the theme's
 *     template never reaches (checked on the live site, 2026-12-04). So on a
 *     product category page the finished HTML is rewritten before it is sent
 *     (an output buffer): the term-description block in the products header
 *     keeps the intro, and the rest is added before </body>. The WooCommerce
 *     filter is kept for a theme that does use it.
 *   - A small script moves the rest right after the products grid (after the
 *     page links, when minuto-category-pagination shows them), the pattern
 *     that plugin uses, since the theme does not fire WooCommerce's loop
 *     hooks. Without JavaScript it stays at the bottom of the page, still in
 *     the HTML.
 *   - If the block is not exactly where expected, the page is sent unchanged.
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
		$end   = stripos( $html, '</p>' );
		$blank = preg_match( '/\R[ \t]*\R/u', $html, $bm, PREG_OFFSET_CAPTURE ) ? $bm[0][1] : false;
		if ( false !== $end && ( false === $blank || $end < $blank ) ) {
			$intro = substr( $html, 0, $end + 4 );
			$rest  = substr( $html, $end + 4 );
		} elseif ( false !== $blank ) {
			// Plain-text paragraphs: WordPress turns each blank line into </p><p>.
			$intro = substr( $html, 0, $blank );
			$rest  = substr( $html, $blank + strlen( $bm[0][0] ) );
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

/** The block added under the grid: its HTML, a little CSS and the script that moves it. */
function minuto_catdesc_more_html( $rest_html ) {
	return '<style>.minuto-catdesc-more{max-width:72rem;margin:2rem auto;padding:0 1rem;box-sizing:border-box}.minuto-catdesc-more h2{font-size:1.25rem;margin:1.25rem 0 .5rem}</style>'
		. '<div class="term-description minuto-catdesc-more" id="minuto-catdesc-more">' . $rest_html . '</div>'
		. '<script>(function(){var el=document.getElementById("minuto-catdesc-more");if(!el)return;var grid=null,els=document.querySelectorAll("[wire\\\\:snapshot]");for(var i=0;i<els.length;i++){var s=els[i].getAttribute("wire:snapshot")||"";if(s.indexOf("\\"name\\":\\"products-grid\\"")!==-1){grid=els[i];break;}}if(!grid)return;var nav=document.querySelector(".mcp-pagination");var anchor=(nav&&grid.nextElementSibling===nav)?nav:grid;anchor.insertAdjacentElement("afterend",el);})();</script>';
}

/** The description HTML as WooCommerce prints it. */
function minuto_catdesc_format( $html ) {
	return function_exists( 'wc_format_content' ) ? wc_format_content( wp_kses_post( $html ) ) : wpautop( wp_kses_post( $html ) );
}

/**
 * Rewrites a finished category page: the first term-description block after
 * the WooCommerce products header gets $intro_html as its content, and
 * $more_block is added before </body>. Returns the page unchanged when the
 * header, the block, its closing tag or </body> is not where expected.
 */
function minuto_catdesc_rewrite_html( $html, $intro_html, $more_block ) {
	$header = strpos( $html, 'class="woocommerce-products-header"' );
	if ( false === $header ) {
		return $html;
	}
	$header_end = strpos( $html, '</header>', $header );
	if ( false === $header_end || ! preg_match( '/<div\b[^>]*\bclass="[^"]*\bterm-description\b[^"]*"[^>]*>/', $html, $m, PREG_OFFSET_CAPTURE, $header ) || $m[0][1] > $header_end ) {
		return $html;
	}
	$open_end = $m[0][1] + strlen( $m[0][0] );
	// The matching </div>: count nested <div>s inside the block.
	$depth = 1;
	$pos   = $open_end;
	$close = null;
	while ( $depth > 0 && preg_match( '/<(\/?)div\b[^>]*>/i', $html, $t, PREG_OFFSET_CAPTURE, $pos ) ) {
		$depth += '/' === $t[1][0] ? -1 : 1;
		$pos    = $t[0][1] + strlen( $t[0][0] );
		if ( 0 === $depth ) {
			$close = $t[0][1];
		}
	}
	$body = strripos( $html, '</body>' );
	if ( null === $close || $close > $header_end || false === $body || $body < $close ) {
		return $html;
	}
	return substr( $html, 0, $open_end ) . $intro_html . substr( $html, $close, $body - $close ) . $more_block . substr( $html, $body );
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
		echo minuto_catdesc_more_html( minuto_catdesc_format( $rest ) ); // phpcs:ignore WordPress.Security.EscapeOutput -- wp_kses_post in minuto_catdesc_format
	},
	6
);

// The theme prints the description itself, so the filter above never runs on
// this site: rewrite the finished page instead. Started late on
// template_redirect so this buffer sits inside WP Rocket's, and Rocket caches
// the rewritten page.
add_action(
	'template_redirect',
	function () {
		if ( is_admin() || is_feed() || ! function_exists( 'is_product_category' ) || ! is_product_category() ) {
			return;
		}
		$term = get_queried_object();
		if ( ! $term || ! isset( $term->term_id, $term->description ) || ! minuto_catdesc_enabled( minuto_catdesc_mode(), minuto_catdesc_terms(), $term->term_id ) ) {
			return;
		}
		list( $intro, $rest ) = minuto_catdesc_split( $term->description );
		if ( '' === $rest ) {
			return;
		}
		ob_start(
			function ( $html ) use ( $intro, $rest ) {
				// Already split by the WooCommerce filter (a theme that uses it).
				if ( '' !== (string) $GLOBALS['minuto_catdesc_rest'] || false !== strpos( $html, 'id="minuto-catdesc-more"' ) ) {
					return $html;
				}
				return minuto_catdesc_rewrite_html( $html, minuto_catdesc_format( $intro ), minuto_catdesc_more_html( minuto_catdesc_format( $rest ) ) );
			}
		);
	},
	99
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
