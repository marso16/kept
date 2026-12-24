-- Each person's colour for a chat: it tints that chat's bubbles, header and
-- wallpaper on their own devices only. NULL means the colour chosen from the
-- chat's name.
ALTER TABLE conversation_members
    ADD COLUMN color TEXT CHECK (color IN ('coral', 'teal', 'moss', 'ochre', 'clay', 'olive', 'rose', 'slate'));
