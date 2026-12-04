<?php
// php wp-plugins/minuto-product-faq/tests/category_description_test.php — the pure split and switch, with WordPress stubs.
define( 'ABSPATH', __DIR__ );
function add_action() {}
function add_filter() {}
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

echo $f ? "\n$f failed\n" : "\nall passed\n";
exit( $f ? 1 : 0 );
