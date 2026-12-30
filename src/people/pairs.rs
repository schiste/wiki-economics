//! Which numbers of people who moved between two editions can be told.

use super::privacy::FEWEST;

/// The pairs of one edition and year, from the most people down, that tell no more
/// than the published outcomes do.
///
/// `shown` holds these outcomes. If one is withheld, its pairs are too. If the pairs that
/// are told leave only a few people for all other editions, another pair is withheld.
pub(super) fn tellable(
    pairs: impl IntoIterator<Item = (usize, u32)>,
    english: Option<usize>,
    shown: &[Option<u64>],
) -> Vec<(usize, u32)> {
    let (mut to_english, mut others): (Vec<_>, Vec<_>) = pairs
        .into_iter()
        .filter(|(_, people)| *people >= FEWEST)
        .partition(|(to, _)| Some(*to) == english);
    to_english.retain(|_| shown[1].is_some());
    others.sort_by_key(|(to, people)| (std::cmp::Reverse(*people), *to));
    let few = 1..u64::from(FEWEST);
    let untold = |told: &[(usize, u32)]| {
        let told: u64 = told.iter().map(|(_, people)| u64::from(*people)).sum();
        shown[2].map(|all| all - told)
    };
    while !others.is_empty() && untold(&others).is_none_or(|people| few.contains(&people)) {
        others.pop();
    }
    to_english.append(&mut others);
    to_english
}

#[test]
fn a_pair_never_tells_more_than_the_outcomes() {
    const ENGLISH: usize = 9;
    let told = |pairs: &[(usize, u32)], english, others| {
        let shown = [Some(100), english, others, Some(0), None];
        tellable(pairs.iter().copied(), Some(ENGLISH), &shown)
    };
    let to_english = [(ENGLISH, 30)];
    assert_eq!(told(&to_english, Some(30), Some(0)), to_english);
    assert_eq!(told(&to_english, None, Some(0)), []);
    // Everyone is told, or enough people are left.
    assert_eq!(
        told(&[(1, 30), (2, 40)], Some(0), Some(70)),
        [(2, 40), (1, 30)]
    );
    assert_eq!(told(&[(1, 30), (2, 24)], Some(0), Some(80)), [(1, 30)]);
    // Ten people went elsewhere: another pair is withheld with them.
    assert_eq!(
        told(&[(1, 30), (2, 40), (3, 10)], Some(0), Some(80)),
        [(2, 40)]
    );
    assert_eq!(told(&[(1, 30), (3, 10)], Some(0), Some(40)), []);
    assert_eq!(told(&[(1, 30)], Some(0), None), []);
}
