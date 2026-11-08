import CategorySections from "./CategorySections";

function Seeds({ onCartUpdate, searchQuery = "" }) {
  return (
    <CategorySections
      selectedCategory="seeds"
      onCartUpdate={onCartUpdate}
      searchQuery={searchQuery}
    />
  );
}

export default Seeds;