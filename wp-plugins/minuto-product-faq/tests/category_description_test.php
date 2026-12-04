<?php
// php wp-plugins/minuto-product-faq/tests/category_description_test.php — the pure split and switch, with WordPress stubs.
define( 'ABSPATH', __DIR__ );
function add_action() {}
function add_filter() {}
function wp_kses_post( $s ) { return $s; }
function wpautop( $s ) { return $s; }
require __DIR__ . '/../includes/category-description.php';
$f = 0;
function check( $n, $ok, $d = '' ) { global $f; echo ( $ok ? 'ok   ' : 'FAIL ' ) . $n . ( $ok || '' === $d ? '' : " — $d" ) . "\n"; if ( ! $ok ) $f++; }

// The live פולי קפה text (2026-12-04): paragraphs with "heading:<br />" lines, no <h2>.
$live = "<p>פולי קפה טריים בקלייה מקומית ברחובות הם הלב של מינוטו. אנו מציעים מבחר רחב.</p>\n<p>קפה ספשלטי ופולים חד-זניים:<br />\nהמומחיות שלנו היא להביא אליכם קפה איכותי.</p>\n<p>תערובות הבית (בלנדים):<br />\nאריסטו, אינטנסו, טריאסט.</p>";
list( $i, $r ) = minuto_catdesc_split( $live );
check( 'no <h2>: intro is the first paragraph', 0 === strpos( $i, '<p>פולי קפה טריים' ) && '</p>' === substr( $i, -4 ), $i );
check( 'no <h2>: the rest starts at the second paragraph', 0 === strpos( $r, '<p>קפה ספשלטי' ), $r );
check( 'no words are lost', minuto_catdesc_words( $live ) === minuto_catdesc_words( $i ) + minuto_catdesc_words( $r ) );

$h = '<p>פתיח קצר.</p><p>עוד שורה.</p><h2>חד-זניים</h2><p>טקסט.</p><h2>תערובות</h2><p>עוד.</p>';
list( $i, $r ) = minuto_catdesc_split( $h );
check( 'with <h2>: intro is everything before the first heading', '<p>פתיח קצר.</p><p>עוד שורה.</p>' === $i, $i );
check( 'with <h2>: the rest starts at the first heading', 0 === strpos( $r, '<h2>חד-זניים</h2>' ), $r );

list( $i, $r ) = minuto_catdesc_split( '<h2>כותרת</h2><p>פסקה ראשונה.</p><p>שנייה.</p>' );
check( 'text that opens with a heading: falls back to the first paragraph', '<h2>כותרת</h2><p>פסקה ראשונה.</p>' === $i && '<p>שנייה.</p>' === $r, "$i | $r" );

list( $i, $r ) = minuto_catdesc_split( '<p>רק פתיח אחד.</p>' );
check( 'one paragraph only: unchanged, nothing to move', '<p>רק פתיח אחד.</p>' === $i && '' === $r );
list( $i, $r ) = minuto_catdesc_split( 'טקסט בלי תגיות בכלל' );
check( 'plain text without tags: unchanged', 'טקסט בלי תגיות בכלל' === $i && '' === $r );
list( $i, $r ) = minuto_catdesc_split( '' );
check( 'empty: unchanged', '' === $i && '' === $r );

check( 'mode on: every category', minuto_catdesc_enabled( 'on', array(), 55 ) );
check( 'mode test: only listed categories', minuto_catdesc_enabled( 'test', array( 379 ), 379 ) && ! minuto_catdesc_enabled( 'test', array( 379 ), 380 ) );
check( 'mode off: none', ! minuto_catdesc_enabled( 'off', array( 379 ), 379 ) );

// ── v0.8.1: rewriting the finished page (structure of the live category page) ──
$page = '<html><body><main id="main"><nav class="woocommerce-breadcrumb">x</nav>'
	. "\n    <header class=\"woocommerce-products-header\">\n      <div class=\"term-description\"><p>פתיח קצר.</p>\r\n<p>שאר הטקסט.</p></div>    </header>"
	. '<section wire:snapshot="{&quot;name&quot;:&quot;products-grid&quot;}">מוצרים</section></main><div class="mcp-pagination">1 2</div></body></html>';
$more = minuto_catdesc_more_html( '<p>שאר הטקסט.</p>' );
$out  = minuto_catdesc_rewrite_html( $page, '<p>פתיח קצר.</p>', $more );
check( 'rewrite: header keeps the intro only', false !== strpos( $out, '<div class="term-description"><p>פתיח קצר.</p></div>    </header>' ), $out );
check( 'rewrite: the rest is added right before </body>', false !== strpos( $out, $more . '</body>' ) );
check( 'rewrite: everything else is unchanged', str_replace( array( $more, '<p>פתיח קצר.</p></div>' ), array( '', "<p>פתיח קצר.</p>\r\n<p>שאר הטקסט.</p></div>" ), $out ) === $page );
check( 'rewrite: no products header → unchanged', minuto_catdesc_rewrite_html( '<body><div class="term-description">x</div></body>', 'a', 'b' ) === '<body><div class="term-description">x</div></body>' );
$noDesc = '<body><header class="woocommerce-products-header"><h1>t</h1></header><div class="term-description">elsewhere</div></body>';
check( 'rewrite: a term-description outside the header is not touched', minuto_catdesc_rewrite_html( $noDesc, 'a', 'b' ) === $noDesc );
$nested = '<body><header class="woocommerce-products-header"><div class="term-description"><div class="x"><p>a</p></div><p>b</p></div></header>tail</body>';
check( 'rewrite: nested <div> inside the description is handled', minuto_catdesc_rewrite_html( $nested, '<p>a</p>', 'M' ) === '<body><header class="woocommerce-products-header"><div class="term-description"><p>a</p></div></header>tailM</body>' );
$unclosed = '<body><header class="woocommerce-products-header"><div class="term-description"><p>a</p></header></body>';
check( 'rewrite: unclosed block → unchanged', minuto_catdesc_rewrite_html( $unclosed, 'a', 'b' ) === $unclosed );
check( 'rewrite: no </body> → unchanged', minuto_catdesc_rewrite_html( '<header class="woocommerce-products-header"><div class="term-description">x</div></header>', 'a', 'b' ) === '<header class="woocommerce-products-header"><div class="term-description">x</div></header>' );
check( 'more block: carries its id and the move script', false !== strpos( $more, 'id="minuto-catdesc-more"' ) && false !== strpos( $more, '[wire\\\\:snapshot]' ) );

// ── v0.8.2: the description as WordPress stores it on this site (plain text, blank lines) ──
$stored = "פולי קפה טריים בקלייה מקומית ברחובות הם הלב של מינוטו. \r\n\r\nקפה ספשלטי ופולים חד-זניים:\r\nהמומחיות שלנו היא להביא קפה איכותי.\r\n\r\nתערובות הבית (בלנדים):\r\nאריסטו ואינטנסו.";
list( $i, $r ) = minuto_catdesc_split( $stored );
check( 'plain text: intro ends at the first blank line', 'פולי קפה טריים בקלייה מקומית ברחובות הם הלב של מינוטו.' === $i, $i );
check( 'plain text: the rest starts at the next paragraph', 0 === strpos( $r, 'קפה ספשלטי ופולים חד-זניים:' ), $r );
check( 'plain text: no words are lost', minuto_catdesc_words( $stored ) === minuto_catdesc_words( $i ) + minuto_catdesc_words( $r ) );
list( $i, $r ) = minuto_catdesc_split( "שורה אחת\nושורה שנייה באותה פסקה" );
check( 'plain text, one paragraph (single line breaks only): unchanged', "שורה אחת\nושורה שנייה באותה פסקה" === $i && '' === $r );
list( $i, $r ) = minuto_catdesc_split( "<p>פתיח</p>\n\nשאר" );
check( 'a </p> before the first blank line wins', '<p>פתיח</p>' === $i && 'שאר' === $r, "$i | $r" );

echo $f ? "\n$f failed\n" : "\nall passed\n";
exit( $f ? 1 : 0 );
