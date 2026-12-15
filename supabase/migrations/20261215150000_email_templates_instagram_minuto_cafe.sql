-- The automated-email footers link Instagram to @minuto_coffee, which is not
-- Minuto's account. The real account is @minuto_cafe.
-- Touches only the Instagram URL inside the stored templates; nothing else in
-- the rows changes. Safe to run twice: the second run matches no rows.
UPDATE email_automation_templates
SET body_html_template = replace(body_html_template,
                                 'https://www.instagram.com/minuto_coffee/',
                                 'https://www.instagram.com/minuto_cafe/'),
    updated_at = now()
WHERE body_html_template LIKE '%instagram.com/minuto_coffee/%';
