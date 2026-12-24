const updateVendorSchema = z.object({
  name: z.string().min(2).max(120).optional(),
  phone: z.string().max(32).optional().nullable(),
  whatsapp: z.string().max(32).optional().nullable(),
  address: z.string().max(300).optional().nullable(),
  lat: z.number().optional().nullable(),
  lng: z.number().optional().nullable(),
});

router.put('/me', requireVendorAuth, async (req, res) => {
  try {
    const parsed = updateVendorSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid shop details', details: parsed.error.issues });
    }

    const current = await pool.query(`SELECT * FROM vendors WHERE id = $1`, [req.vendor.id]);
    const v = current.rows[0];
    if (!v) return res.status(404).json({ error: 'Vendor not found' });

    const d = parsed.data;
    const newName = d.name ?? v.name;
    let newSlug = v.slug;
    if (d.name && d.name !== v.name) {
      const base = slugify(d.name) || 'vendor';
      newSlug = base;
      let suffix = 1;
      while (true) {
        const ex = await pool.query('SELECT id FROM vendors WHERE slug = $1 AND id <> $2', [newSlug, req.vendor.id]);
        if (ex.rows.length === 0) break;
        newSlug = `${base}-${suffix++}`;
      }
    }

    const result = await pool.query(
      `UPDATE vendors SET
         name = $1,
         slug = $2,
         phone = $3,
         whatsapp = $4,
         address = $5,
         lat = $6,
         lng = $7
       WHERE id = $8
       RETURNING id, name, slug, phone, whatsapp, address, lat, lng, active, created_at`,
      [
        newName,
        newSlug,
        d.phone !== undefined ? (d.phone || null) : v.phone,
        d.whatsapp !== undefined ? (d.whatsapp || null) : v.whatsapp,
        d.address !== undefined ? (d.address || null) : v.address,
        d.lat !== undefined ? d.lat : v.lat,
        d.lng !== undefined ? d.lng : v.lng,
        req.vendor.id,
      ]
    );

    res.json({ vendor: result.rows[0] });
  } catch (err) {
    console.error('Update vendor error:', err.message);
    res.status(500).json({ error: 'Could not update shop details' });
  }
});